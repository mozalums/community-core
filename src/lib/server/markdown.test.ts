import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown } from './markdown';

test('a scheme-less host in landing copy still becomes a link', () => {
	const html = renderMarkdown('Visit www.example.com or example.org.');
	assert.match(html, /<a href="http:\/\/www\.example\.com">www\.example\.com<\/a>/);
	assert.match(html, /<a href="http:\/\/example\.org">example\.org<\/a>/);
});

test('URLs with a scheme and bare email addresses become links', () => {
	const html = renderMarkdown('See https://ok.example/x or write me@example.org.');
	assert.match(html, /<a href="https:\/\/ok\.example\/x">/);
	assert.match(html, /<a href="mailto:me@example\.org">/);
});

test('raw HTML in landing copy is escaped, not rendered', () => {
	const html = renderMarkdown('<script>alert(1)</script>');
	assert.doesNotMatch(html, /<script>/);
	assert.match(html, /&lt;script&gt;/);
});
