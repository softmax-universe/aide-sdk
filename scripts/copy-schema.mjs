import { copyFileSync, mkdirSync } from 'node:fs'
mkdirSync('dist/generated', { recursive: true })
for (const extension of ['json', 'd.ts'])
  copyFileSync(`src/generated/agent-contract.${extension}`, `dist/generated/agent-contract.${extension}`)
copyFileSync('src/generated/aide-work.d.ts', 'dist/generated/aide-work.d.ts')
