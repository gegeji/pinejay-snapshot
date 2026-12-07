import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BrowserRouter, Link, Route, Routes, useLocation, useParams } from 'react-router-dom';

import { BackLink } from './BackLink';
import { resetNavigationHistory, useNavigationHistory } from '../../lib/navigationHistory';

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname + location.search}</output>;
}

function Fragment() {
  const { id } = useParams();
  return (
    <main>
      <BackLink to="/fragments">片段</BackLink>
      <h1>对话片段 {id}</h1>
      <Link to="/fragment/G">open G</Link>
      <Link to="/checks">open checks</Link>
    </main>
  );
}

function Shell() {
  useNavigationHistory();
  return (
    <>
      <Where />
      <Routes>
        <Route
          path="/fragments"
          element={
            <main>
              <h1>片段</h1>
              <Link to="/fragments?kind=chat">chat only</Link>
              <Link to="/fragment/F">open F</Link>
            </main>
          }
        />
        <Route
          path="/checks"
          element={
            <main>
              <h1>系统核查</h1>
              <Link to="/fragment/F">open F</Link>
              <Link to="/fragment/G">open G</Link>
            </main>
          }
        />
        <Route
          path="/untitled"
          element={
            <main>
              <Link to="/fragment/F">open F</Link>
            </main>
          }
        />
        <Route path="/fragment/:id" element={<Fragment />} />
      </Routes>
    </>
  );
}

function start(path: string) {
  window.history.replaceState(null, '', path);
  resetNavigationHistory();
  render(
    <BrowserRouter>
      <Shell />
    </BrowserRouter>,
  );
}

const historyIndex = () => (window.history.state as { idx?: number } | null)?.idx;
const where = () => screen.getByTestId('where').textContent;
const backLink = () => document.querySelector('[data-back-link]') as HTMLElement;
const press = (element: HTMLElement, init?: MouseEventInit) =>
  act(() => {
    fireEvent.pointerDown(element);
    fireEvent.click(element, init);
  });
const click = (name: string) => press(screen.getByRole('link', { name }));

describe('BackLink', () => {
  beforeEach(() => resetNavigationHistory());
  afterEach(() => cleanup());

  it('steps back to the list the page was opened from, with its query', async () => {
    start('/fragments');
    click('chat only');
    click('open F');
    expect(where()).toBe('/fragment/F');
    expect(backLink()).toHaveTextContent('片段');
    press(backLink());
    await waitFor(() => expect(where()).toBe('/fragments?kind=chat'));
    expect(historyIndex()).toBe(1);
  });

  it('names the page the person came from and steps back one entry to it', async () => {
    start('/checks');
    click('open F');
    expect(backLink()).toHaveTextContent('系统核查');
    press(backLink());
    await waitFor(() => expect(where()).toBe('/checks'));
    expect(historyIndex()).toBe(0);
  });

  it('returns to the previous detail page, not past it to the list', async () => {
    start('/fragments');
    click('open F');
    click('open G');
    expect(backLink()).toHaveTextContent('对话片段 F');
    press(backLink());
    await waitFor(() => expect(where()).toBe('/fragment/F'));
    expect(historyIndex()).toBe(1);
  });

  it('never jumps back to an older visit of the list', async () => {
    start('/fragments');
    click('open F');
    click('open checks');
    click('open G');
    press(backLink());
    await waitFor(() => expect(where()).toBe('/checks'));
    expect(historyIndex()).toBe(2);
  });

  it('opens the list afresh when this tab has no page behind', async () => {
    start('/fragment/F');
    expect(backLink()).toHaveTextContent('片段');
    press(backLink());
    await waitFor(() => expect(where()).toBe('/fragments'));
    expect(historyIndex()).toBe(1);
  });

  it('keeps the list name and opens the list when the page behind has no title on record', async () => {
    start('/untitled');
    click('open F');
    expect(backLink()).toHaveTextContent('片段');
    press(backLink());
    await waitFor(() => expect(where()).toBe('/fragments'));
    expect(historyIndex()).toBe(2);
  });

  it('leaves a modified click to the browser', async () => {
    start('/checks');
    click('open F');
    press(backLink(), { ctrlKey: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(where()).toBe('/fragment/F');
  });
});
