export default ({ quality }) => ({
  name: 'night-shift',
  entry: 'index.html',
  inputs: [],
  width: quality === 'preview' ? 1280 : 3840,
  height: quality === 'preview' ? 720 : 2160,
  viewport: { width: 1280, height: 720 },
  fps: 30,
  frameCount: 270,
  shots: [
    { id: 'wait', start: 0, end: 180 },
    { id: 'tick', start: 180, end: 240 },
    { id: 'midnight', start: 240, end: 270 },
  ],
  holds: [{ start: 0, end: 180 }],
})
