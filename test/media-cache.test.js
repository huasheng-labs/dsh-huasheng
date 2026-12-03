import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { cacheKey, createMediaCache, parseRange, typeOfUrl } from '../lib/media-cache.js'

test('cacheKey 忽略签名参数', () => {
  assert.equal(cacheKey('https://cdn.example/a/b.mp4?deadline=1&sig=x'), cacheKey('https://cdn.example/a/b.mp4?deadline=2&sig=y'))
  assert.notEqual(cacheKey('https://cdn.example/a/b.mp4'), cacheKey('https://cdn.example/a/c.mp4'))
})

test('本地文件回给浏览器的类型按原地址扩展名', () => {
  assert.equal(typeOfUrl('https://cdn.example/a/v.wav?X-Amz-Signature=1'), 'audio/wav')
  assert.equal(typeOfUrl('https://cdn.example/a/v.m4a'), 'audio/mp4')
  assert.equal(typeOfUrl('https://cdn.example/a/output.webm'), 'video/webm')
  assert.equal(typeOfUrl('https://cdn.example/a/p1'), 'video/mp4')
})

test('parseRange', () => {
  assert.deepEqual(parseRange('bytes=0-', 10), [0, 9])
  assert.deepEqual(parseRange('bytes=2-4', 10), [2, 4])
  assert.deepEqual(parseRange('bytes=-3', 10), [7, 9])
  assert.equal(parseRange('bytes=12-', 10), null)
  assert.equal(parseRange('items=0-1', 10), null)
})

function fakeRes() {
  const res = new PassThrough()
  const chunks = []
  res.on('data', (c) => chunks.push(c))
  res.headers = {}
  res.setHeader = (k, v) => { res.headers[k] = v }
  res.body = () => Buffer.concat(chunks).toString()
  return res
}

test('按顺序下载到本地，之后从本地回并支持 Range', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hs-cache-'))
  try {
    const order = []
    const fetchFn = async (url) => { order.push(url); return new Response(`data:${new URL(url).pathname}`, { headers: { 'content-type': 'video/mp4' } }) }
    const cache = createMediaCache({ dir, fetchFn, concurrency: 1 })
    const keys = cache.prefetch(['https://cdn.example/1.mp4?s=a', 'https://cdn.example/2.mp4?s=b'])
    for (let i = 0; i < 50 && (await cache.status(keys)).cached < 2; i++) await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(order, ['https://cdn.example/1.mp4?s=a', 'https://cdn.example/2.mp4?s=b'])
    assert.deepEqual(await cache.status(keys), { cached: 2, total: 2, failed: 0 })
    assert.equal(await readFile(join(dir, `${keys[0]}.mp4`), 'utf8'), 'data:/1.mp4')
    const res = fakeRes()
    const served = await cache.serve({ headers: { range: 'bytes=5-7' }, method: 'GET' }, res, 'https://cdn.example/1.mp4?s=new')
    assert.equal(served, true)
    assert.equal(res.statusCode, 206)
    assert.equal(res.headers['content-range'], 'bytes 5-7/11')
    assert.equal(res.body(), '/1.')
    assert.equal(await cache.serve({ headers: {}, method: 'GET' }, fakeRes(), 'https://cdn.example/3.mp4'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
