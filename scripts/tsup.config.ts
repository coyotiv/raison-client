import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsup'

const licenses = ['LICENSE', 'node_modules/fflate/LICENSE'].map((path) => readFileSync(path, 'utf8'))

export default defineConfig({
  entry: ['scripts/promptlayer.ts'],
  outDir: 'scripts/dist',
  format: ['cjs'],
  outExtension: () => ({ js: '.cjs' }),
  target: 'node22',
  banner: { js: `/*\n${licenses.join('\n\n')}\n*/` },
})
