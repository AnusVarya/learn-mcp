// Vite's ?raw import: a file's contents as a string (test/retrieval-eval.test.ts
// reads the real policy files and the question set this way).
declare module "*?raw" {
  const content: string;
  export default content;
}
