// Vite's ?raw import: a file's contents as a string (test/retrieval-eval.test.ts
// reads the real policy files and the question set this way).
declare module "*?raw" {
  const content: string;
  export default content;
}

// Vite's import.meta.glob: many files at once (test/no-token-passthrough.test.ts
// reads every source file this way). Only the eager, ?raw form is used here.
interface ImportMeta {
  glob(pattern: string | string[], options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
}
