import { createComponentStudio } from '../../dist/studio-runtime.js'
import { mountCube } from './cube.mjs'

// Capture replays a resolved placement on its local clock, including fractional trims.
export function mount({ data }) {
  const stage = createComponentStudio([{ ...data, mount: mountCube }])
  return {
    sample: ({ time }) => stage.seek(time * 1000),
    dispose: () => stage.dispose(),
  }
}
