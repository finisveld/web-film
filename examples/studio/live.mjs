import { createComponentStudio } from '../../dist/studio-runtime.js'
import { mountCube } from './cube.mjs'
import { scenes } from './scenes.mjs'
import overrides from './overrides.json' with { type: 'json' }

window.filmStudio = createComponentStudio(
  scenes.map((scene) => ({ ...scene, mount: mountCube })),
  overrides
)
