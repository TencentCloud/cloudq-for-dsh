import { defineConfig } from 'tsdown'

const packageId = 'dsh-cloudq'
const clientExternals = ['react', 'react/jsx-runtime']

export default defineConfig([
  {
    name: `${packageId}/host`,
    entry: { index: 'src/index.js' },
    outDir: 'lib',
    format: 'esm',
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: {
      neverBundle: [
        '@deepseek-ai/schemastery',
        'js-yaml',
        '@deepseek-ai/dsh-app-boot',
      ],
    },
  },
  {
    name: `${packageId}/client`,
    entry: { client: 'src/client/index.js' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    dts: false,
    sourcemap: false,
    clean: false,
    external: clientExternals,
    noExternal: id => clientExternals.includes(id) ? undefined : true,
    outputOptions: {
      entryFileNames: 'client.js',
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(packageId)}, factory: (require) => {`,
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
])
