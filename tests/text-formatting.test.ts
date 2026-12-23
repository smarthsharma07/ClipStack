import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCodeLikeText } from '../src/components/text-formatting';

test('ordinary multiline text keeps normal typography', () => {
  assert.equal(
    isCodeLikeText(
      'A note with a few lines.\nPlease remember to call tomorrow.',
    ),
    false,
  );
  assert.equal(
    isCodeLikeText('An indented note:\n  keep this in mind.'),
    false,
  );
});

test('recognizes clear multiline source-code structure', () => {
  assert.equal(
    isCodeLikeText('const user = {\n    name: "ClipStack"\n};'),
    true,
  );
});
