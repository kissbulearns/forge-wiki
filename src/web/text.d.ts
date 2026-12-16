// esbuild bundles .md files as plain text (loader 'text' in esbuild.mjs).
declare module '*.md' {
  const text: string;
  export default text;
}
