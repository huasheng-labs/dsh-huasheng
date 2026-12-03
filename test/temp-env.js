// 测试不碰真实的 ~/.config/dsh-huasheng 和 ~/.cache/dsh-huasheng：状态文件和缓存目录指到临时目录
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function useTempDirs() {
  if (!process.env.DSH_HUASHENG_STATE_DIR) process.env.DSH_HUASHENG_STATE_DIR = await mkdtemp(join(tmpdir(), 'dsh-huasheng-state-'))
  if (!process.env.DSH_HUASHENG_CACHE_DIR) process.env.DSH_HUASHENG_CACHE_DIR = await mkdtemp(join(tmpdir(), 'dsh-huasheng-cache-'))
  return { state: process.env.DSH_HUASHENG_STATE_DIR, cache: process.env.DSH_HUASHENG_CACHE_DIR }
}
