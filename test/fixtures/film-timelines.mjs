// Synthetic timelines. All durations, copy, filenames and signatures are test data.
const cdn = 'https://cdn.example'
const visual = (name, start, end) => ({
  type: 'video', src: `${cdn}/${name}.mp4`, position: [960, 540], start, end,
})
const audio = (name, duration, options = {}) => ({
  type: 'audio', src: `${cdn}/${name}.wav`, duration, ...options,
})
const gap = (duration) => ({ type: 'placeholder', duration })
const voice = (number, duration) => audio(`voice-${number}`, duration, {
  src: `${cdn}/voice-${number}.wav?X-Amz-Date=20990101T000000Z&X-Amz-Signature=sample-one`,
})

// Several trimmed clips on one track, with an independently mixed soundtrack.
export const MULTI = {
  version: 1,
  timeline: {
    composition: { size: [1920, 1080], duration: 15 },
    timelines: [
      { nodes: [visual('intro', 1, 4), visual('demo', 0.5, 5), visual('detail', 2, 5), visual('outro', 1.5, 6)] },
      { nodes: [audio('mix', 15)] },
    ],
  },
  presentation: { cover: { url: `${cdn}/multi-cover.jpg` } },
}

// One clip, three voice segments separated by gaps, three sound effects and looping music.
export const TRACKS = {
  version: 2,
  timeline: {
    composition: { size: [1920, 1080], duration: 12 },
    timelines: [
      { nodes: [visual('sample', 0.125, 12.125)] },
      { nodes: [gap(0.25), voice(1, 1.5), gap(0.5), voice(2, 2), gap(0.25), voice(3, 1.25)] },
      { nodes: [gap(0.75), audio('tick', 0.25, { volume: 0.5 })] },
      { nodes: [gap(3), audio('bell', 0.5, { volume: 0.25 })] },
      { nodes: [gap(6), audio('tap', 0.125, { volume: 0.75 })] },
      { nodes: [audio('music', 12, { volume: 0.15, loop: true })] },
    ],
  },
  presentation: {
    chapter: { chapters: [2.25, 4.5, 8] },
    scripts: { cues: [
      { start: 0.25, end: 1.75, text: '首句' },
      { start: 2.25, end: 4.25, text: '第二句' },
      { start: 4.5, end: 5.75, text: '第三句。' },
    ] },
  },
}
