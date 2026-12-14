// WordPiece tokenizer with a tiny inline vocabulary, so it runs without the model files.
// (tests/unit.mjs also checks it against the real vocab.txt when that has been downloaded.)
import { it } from "node:test";
import assert from "node:assert/strict";
import { WordPiece } from "../src/ai/tokenizer.js";

const VOCAB = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "hello", ",", "world", "!", "una", "##ffa", "##ble", "cafe", "tab", "##s", "東", "京"].join("\n");
const wp = new WordPiece(VOCAB + "\r\n", { maxLen: 8 });
const toks = (ids) => ids.map((i) => VOCAB.split("\n")[i]);

it("splits punctuation, lowercases and greedily matches word pieces", () => {
  assert.deepEqual(toks(new WordPiece(VOCAB, { maxLen: 64 }).encode("Hello, World! unaffable")), ["[CLS]", "hello", ",", "world", "!", "una", "##ffa", "##ble", "[SEP]"]);
});

it("strips accents, splits CJK characters and maps unknown words to [UNK]", () => {
  assert.deepEqual(toks(wp.encode("Café 東京 zzz tabs")), ["[CLS]", "cafe", "東", "京", "[UNK]", "tab", "##s", "[SEP]"]);
});

it("truncates to maxLen and always ends with [SEP]", () => {
  const ids = wp.encode("tab tab tab tab tab tab tab tab tab");
  assert.equal(ids.length, 8);
  assert.equal(toks(ids).at(-1), "[SEP]");
});

it("very long words become [UNK]", () => {
  assert.deepEqual(toks(new WordPiece(VOCAB).encode("a".repeat(101))), ["[CLS]", "[UNK]", "[SEP]"]);
});

it("batch pads to the longest text with a matching attention mask", () => {
  const b = new WordPiece(VOCAB).batch(["hello", "hello world !"]);
  assert.deepEqual([b.n, b.len], [2, 5]);
  assert.deepEqual([...b.ids].map(Number), [2, 4, 3, 0, 0, 2, 4, 6, 7, 3]);
  assert.deepEqual([...b.mask].map(Number), [1, 1, 1, 0, 0, 1, 1, 1, 1, 1]);
  assert.ok([...b.types].every((t) => t === 0n));
});
