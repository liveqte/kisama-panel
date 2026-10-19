// scripts/task-templates/ts-resolve-loader.mjs
// 为无扩展名的相对导入补 .ts / /index.ts 后缀。
// 源码按 vite 习惯写 `from './shell'`，而 node 原生 ESM 要求显式扩展名，
// 这里做一次解析改写，使校验脚本可以直接跑 TypeScript 源码（无需先构建）。
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (err) {
    if (specifier.startsWith('.') && !/\.[a-zA-Z]+$/.test(specifier)) {
      try {
        return await nextResolve(`${specifier}.ts`, context)
      } catch {
        try {
          return await nextResolve(`${specifier}/index.ts`, context)
        } catch {
          throw err
        }
      }
    }
    throw err
  }
}
