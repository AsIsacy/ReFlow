import { defineConfig } from 'vite'
import solidPlugin from 'vite-plugin-solid'
import { crx, CrxPlugin, ManifestV3Export } from '@crxjs/vite-plugin'
import manifest from './manifest.json'

/**
 * @HACK: Chrome 128 implements the use_dynamic_url feature. If it's set to true, chrome will not load
 * the content js file, and crx always set this field to true.
 */
function updateManifestPlugin(): CrxPlugin {
  return {
    name: 'update-manifest',
    enforce: 'post',
    renderCrxManifest(manifest) {
      for (const resource of manifest.web_accessible_resources ?? []) {
        if (typeof resource !== 'string') {
          resource.use_dynamic_url = false
        }
      }
      return manifest
    }
  }
}

export default defineConfig({
  build: {
    outDir: 'build',
    target: 'esnext',
    rollupOptions: {
      input: {
        review: 'src/review.html'
      }
    },
    sourcemap: false
  },
  server: {
    cors: false
  },
  plugins: [solidPlugin(), crx({ manifest: manifest as ManifestV3Export }), updateManifestPlugin()]
})
