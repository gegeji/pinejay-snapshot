import { describe, expect, it } from 'bun:test';

import { parseMessageBlocks } from './message-blocks.js';

describe('parseMessageBlocks', () => {
  it('splits text and closed blocks in source order, trimming block bodies', () => {
    expect(
      parseMessageBlocks('before <message to="a"> hi \n</message> mid <message to="b">there</message> after'),
    ).toEqual([
      { kind: 'text', text: 'before ' },
      { kind: 'block', to: 'a', body: 'hi', open: false },
      { kind: 'text', text: ' mid ' },
      { kind: 'block', to: 'b', body: 'there', open: false },
      { kind: 'text', text: ' after' },
    ]);
  });

  it('returns plain text as one segment and nothing for an empty string', () => {
    expect(parseMessageBlocks('just text')).toEqual([{ kind: 'text', text: 'just text' }]);
    expect(parseMessageBlocks('')).toEqual([]);
  });

  it('leaves an unclosed block as plain text unless open blocks are requested', () => {
    const text = 'x <message to="a">half written';
    expect(parseMessageBlocks(text)).toEqual([{ kind: 'text', text }]);
    expect(parseMessageBlocks(text, { includeOpenBlock: true })).toEqual([
      { kind: 'text', text: 'x ' },
      { kind: 'block', to: 'a', body: 'half written', open: true },
    ]);
  });

  it('returns the open block after the closed ones, without a half-received closing tag', () => {
    expect(
      parseMessageBlocks('<message to="a">one</message><message to="b">two</mess', { includeOpenBlock: true }),
    ).toEqual([
      { kind: 'block', to: 'a', body: 'one', open: false },
      { kind: 'block', to: 'b', body: 'two', open: true },
    ]);
    expect(parseMessageBlocks('<message to="a">two<', { includeOpenBlock: true })).toEqual([
      { kind: 'block', to: 'a', body: 'two', open: true },
    ]);
  });

  it('does not treat a tag that is still being typed as an open block', () => {
    expect(parseMessageBlocks('<message to="a', { includeOpenBlock: true })).toEqual([
      { kind: 'text', text: '<message to="a' },
    ]);
  });

  it('keeps <internal> sections as ordinary text for the caller to strip', () => {
    expect(parseMessageBlocks('<internal>note</internal><message to="a">hi</message>')).toEqual([
      { kind: 'text', text: '<internal>note</internal>' },
      { kind: 'block', to: 'a', body: 'hi', open: false },
    ]);
  });
});
