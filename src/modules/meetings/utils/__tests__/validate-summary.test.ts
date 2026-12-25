import {test} from "node:test";
import assert from "node:assert/strict";
import {validateSummary} from "@/modules/meetings/utils/validate-summary";

test("throws on empty output", () => {
  assert.throws(() => validateSummary([]));
});

test('throw on wrong type',()=>{
  assert.throws(()=>validateSummary([{type:"no-text"}] as never))
})

test('throw on empty text',()=>{
  assert.throws(()=>validateSummary([{content:''}] as never))
})

test('throw success on valid text',()=>{
  assert.throws(()=>validateSummary([{content:'Summary here'}] as never))
})

 