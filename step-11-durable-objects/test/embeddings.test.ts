import { describe, expect, it } from "vitest";
import { workersAiEmbedder } from "../src/search/embed";
import {
  checkEmbeddings,
  EMBEDDING_DIMENSIONS,
  embeddingsSetting,
  TEST_MODEL,
  testConcepts,
  testEmbedder,
  toVectorLiteral,
  WORKERS_AI_BATCH_SIZE,
  WORKERS_AI_MODEL,
} from "../src/search/embeddings";
import { MAX_RULES_PER_DOCUMENT, PolicyTextError, splitIntoPassages } from "../src/search/passages";
import { THRESHOLDS } from "../src/search/search";

// The embedding plumbing, with no database and no network (lesson 19.13 and
// field guide F4). Search itself is tested in instruction 5.

const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0); // both length 1

describe("checkEmbeddings fails loudly on anything but one 1,024-number vector per text", () => {
  const good = () => new Array<number>(EMBEDDING_DIMENSIONS).fill(0.01);

  it("accepts the right shape", () => {
    expect(checkEmbeddings([good(), good()], 2, "m")).toHaveLength(2);
  });

  it.each([
    ["a 768-number vector", [new Array<number>(768).fill(0.1)], 1, /768 numbers.*exactly 1024/],
    ["too few embeddings", [good()], 2, /1 embeddings for 2 texts/],
    ["no list at all", undefined, 1, /no list of embeddings/],
    ["a non-number inside", [[...good().slice(1), Number.NaN]], 1, /isn't a finite number/],
  ])("refuses %s", (_name, vectors, count, message) => {
    expect(() => checkEmbeddings(vectors, count, "m")).toThrow(message);
  });
});

describe("bge-m3 through the AI binding", () => {
  it("sends the texts in batches and returns their vectors in order", async () => {
    const calls: string[][] = [];
    const ai = {
      async run(model: string, inputs: { text: string[] }) {
        expect(model).toBe(WORKERS_AI_MODEL);
        calls.push(inputs.text);
        return { shape: [inputs.text.length, EMBEDDING_DIMENSIONS], data: inputs.text.map((_, i) => new Array(EMBEDDING_DIMENSIONS).fill(i)) };
      },
    };
    const texts = Array.from({ length: WORKERS_AI_BATCH_SIZE + 3 }, (_, i) => `rule ${i}`);
    const vectors = await workersAiEmbedder(ai).embed(texts);
    expect(calls.map((c) => c.length)).toEqual([WORKERS_AI_BATCH_SIZE, 3]);
    expect(vectors).toHaveLength(texts.length);
  });

  it("fails loudly when the model returns the wrong number of dimensions", async () => {
    const ai = { run: async () => ({ shape: [1, 768], data: [new Array(768).fill(0.1)] }) };
    await expect(workersAiEmbedder(ai).embed(["a rule"])).rejects.toThrow(/exactly 1024 numbers/);
  });

  it("fails loudly on an answer that isn't a list of embeddings", async () => {
    const ai = { run: async () => ({ response: [{ id: 0, score: 0.9 }] }) };
    await expect(workersAiEmbedder(ai).embed(["a rule"])).rejects.toThrow(/no list of embeddings/);
  });
});

describe("search thresholds", () => {
  it("are set for exactly the two models, by their real names (search.ts writes them out)", () => {
    expect(Object.keys(THRESHOLDS).sort()).toEqual([WORKERS_AI_MODEL, TEST_MODEL].sort());
  });
});

describe("the EMBEDDINGS setting", () => {
  it("is the real model unless it says test, and refuses anything else", () => {
    expect(embeddingsSetting(undefined)).toBe("workers-ai");
    expect(embeddingsSetting("workers-ai")).toBe("workers-ai");
    expect(embeddingsSetting("test")).toBe("test");
    expect(() => embeddingsSetting("tset")).toThrow(/must be "workers-ai" or "test"/);
  });
});

describe("the test embedder (test-lexicon-v1)", () => {
  it("is deterministic, 1,024 numbers long and of length 1", async () => {
    const [a, b] = await testEmbedder.embed(["Unopened goods may be returned", "Unopened goods may be returned"]);
    expect(testEmbedder.model).toBe(TEST_MODEL);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a).toEqual(b);
    expect(cosine(a!, a!)).toBeCloseTo(1, 10);
  });

  it("puts the customer's words near the policy's, and an unrelated question far away", async () => {
    const [rule, question, offTopic] = await testEmbedder.embed([
      "Unopened goods may be returned within 14 days of delivery, with the invoice, for a full refund.",
      "Can a shop send back sealed boxes and get its money back?",
      "What is the capital of France?",
    ]);
    expect(cosine(rule!, question!)).toBeGreaterThan(0.3);
    expect(cosine(rule!, offTopic!)).toBeLessThan(0.1);
  });

  it("leaves out numbers, which embeddings handle badly (lesson 19.14)", () => {
    expect(testConcepts("15% off for 500,000")).toEqual(["percent", "discount"]);
  });

  it("gives a text with no concepts a vector of its own rather than all zeros", async () => {
    const [v] = await testEmbedder.embed(["?"]);
    expect(v!.some((n) => n !== 0)).toBe(true);
  });

  it("writes pgvector's text form", () => {
    expect(toVectorLiteral([0.5, -1, 0])).toBe("[0.5,-1,0]");
  });
});

describe("splitting a policy into one passage per rule", () => {
  const text = [
    "# Discounts", //                                    line 1
    "", //                                               line 2
    "Owner: Sales manager.", //                          line 3, not a rule
    "", //                                               line 4
    "1. Up to 10% off without asking.", //               line 5
    "2. Above 10% needs the sales manager's", //         line 6
    "   approval first.", //                            line 7, part of rule 2
    "3. Saffron is never discounted.", //                line 8
  ].join("\r\n");

  it("cites each rule by the line a person sees, joining continuation lines", () => {
    expect(splitIntoPassages(text)).toEqual({
      title: "Discounts",
      passages: [
        { line: 5, rule: 1, content: "Up to 10% off without asking." },
        { line: 6, rule: 2, content: "Above 10% needs the sales manager's approval first." },
        { line: 8, rule: 3, content: "Saffron is never discounted." },
      ],
    });
  });

  it("refuses a document with no title, no rules, or too many rules, saying what to fix", () => {
    expect(() => splitIntoPassages("1. A rule")).toThrow(PolicyTextError);
    expect(() => splitIntoPassages("# Title\n\nJust prose.")).toThrow(/no numbered rules/);
    // Line breaks lost on the way in: say so.
    expect(() => splitIntoPassages("# Delivery\\n\\n1. Next day.\\n2. Later.")).toThrow(/arrived as the two characters \\n/);
    expect(() => splitIntoPassages("# Delivery 1. Next day. 2. Later.")).toThrow(/arrived as one line/);
    const many = ["# Many", ...Array.from({ length: MAX_RULES_PER_DOCUMENT + 1 }, (_, i) => `${i + 1}. Rule.`)].join("\n");
    expect(() => splitIntoPassages(many)).toThrow(/the limit is 60/);
  });
});
