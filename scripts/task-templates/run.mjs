// scripts/task-templates/run.mjs
// 入口：注册 TS 解析挂钩后运行 verify.mjs，使校验脚本能直接 import 源码 .ts。
import { register } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
register(pathToFileURL(join(here, 'ts-resolve-loader.mjs')).href)

await import(pathToFileURL(join(here, 'verify.mjs')).href)
