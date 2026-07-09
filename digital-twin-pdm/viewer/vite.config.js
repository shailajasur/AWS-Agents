import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { transformAsync } from '@babel/core';

/* @iot-app-kit/scene-composer ships react-intl messages WITHOUT ids and relies
 * on the consumer's build to inject them via babel-plugin-formatjs. Vite's react
 * plugin doesn't touch node_modules, so formatjs throws "An `id` must be provided"
 * at runtime. This plugin runs babel-plugin-formatjs over the iot-app-kit packages
 * to inject deterministic ids. */
function formatjsForIotAppKit() {
  return {
    name: 'formatjs-iot-app-kit',
    enforce: 'pre',
    async transform(code, id) {
      if (!id.includes('@iot-app-kit')) return null;
      if (!/formatMessage\(|defineMessages?\(|FormattedMessage/.test(code)) return null;
      const res = await transformAsync(code, {
        babelrc: false, configFile: false, filename: id, sourceMaps: true,
        plugins: [['babel-plugin-formatjs', { idInterpolationPattern: '[sha512:contenthash:base64:6]', ast: false }]],
      });
      return res ? { code: res.code, map: res.map } : null;
    },
  };
}

export default defineConfig({
  base: '/3d/',
  plugins: [formatjsForIotAppKit(), react(), nodePolyfills({ globals: { global: true, process: true, Buffer: true } })],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  assetsInclude: ['**/*.hdr', '**/*.glb', '**/*.gltf', '**/*.bin', '**/*.wasm', '**/*.draco'],
  build: { chunkSizeWarningLimit: 8000 },
});
