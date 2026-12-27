import { installPlatform } from './install'

// Imported first by the renderer entry, so the bridge exists before any screen reads it.
installPlatform()
