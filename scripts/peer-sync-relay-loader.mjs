/** Resolve extensionless TypeScript imports for the standalone relay CLI. */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (specifier.startsWith('.') && !specifier.endsWith('.ts') && !specifier.endsWith('.js') && !specifier.endsWith('.mjs')) {
      return nextResolve(`${specifier}.ts`, context)
    }
    throw error
  }
}
