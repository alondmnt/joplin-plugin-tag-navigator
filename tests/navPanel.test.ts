import api from './__mocks__/api';
import { updateNavPanel } from '../src/navPanel';
const { JSDOM } = require('jsdom');

test('both navigation tabs preserve tag text and the original click target', async () => {
  const tag = "#quotes/\"&'<tag>";
  api.settings.values.mockResolvedValue({});
  await updateNavPanel('nav', [{ tag, lines: [3], count: 1, index: 0 }], { '#quotes': 1, [tag]: 1 });
  const dom = new JSDOM(api.views.panels.setHtml.mock.calls[0][1]);
  const links = Array.from(dom.window.document.querySelectorAll('a')) as HTMLAnchorElement[];
  const matches = links.filter(link => link.dataset.tag === tag);
  expect(matches).toHaveLength(2);
  expect(matches.every(link => link.textContent.includes(tag))).toBe(true);
  expect(dom.window.document.querySelector('tag')).toBeNull();
});
