/**
 * Component tests for QuestionCard.
 *
 * These drive the real store rather than stubbing callbacks, so each test proves
 * the whole click → store → outbox path: what the user sees, and what would be
 * sent to pi as a result. The two answer encodings are the point — a single
 * choice must send the option's `raw` byte-for-byte and multiple choice must send
 * bare indices, or the sending extension silently cancels the questionnaire (see
 * the component header and docs/design/in-chat-question-cards.md).
 */
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { QuestionCard, formatTimeLeft, plainBlocks, withdrawnLabel } from './QuestionCard';
import { useChatStore } from '../store';
import type { QuestionCardItem } from '../store';
import type { UiDialogMessage } from '../../../src/shared/messages';
import { MAX_EDITOR_ANSWER_CHARS } from '../../../src/shared/limits';

// `acquireVsCodeApi()` only exists inside a real webview, and the card reaches the
// module transitively (via the shared markdown renderer's copy buttons and link
// interception). Delivery itself is covered in store/dialog-outbox.test.tsx; here
// the assertions are on the store queue, so a stub is enough.
vi.mock('../vscodeApi', () => ({
  vscode: { postMessage: vi.fn() },
}));

// ── Fixtures ─────────────────────────────────────────────────────────────────

const SELECT_DIALOG: UiDialogMessage = {
  type: 'uiDialog',
  id: 'req-1',
  kind: 'select',
  question: 'The file is a FastAPI stub but the API is built on aiohttp. How should I handle it?',
  header: 'REST API file',
  options: [
    {
      raw: '1. Keep the stub — Leave it untouched and document the mismatch.',
      index: 1,
      headline: 'Keep the stub',
      description: 'Leave it untouched and document the mismatch.',
    },
    {
      raw: '2. Rewrite for aiohttp — Replace the FastAPI stub with real aiohttp patterns.',
      index: 2,
      headline: 'Rewrite for aiohttp',
      description: 'Replace the FastAPI stub with real aiohttp patterns.',
      preview: '```python\nasync def handler(request):\n    return web.json_response({})\n```',
    },
    { raw: '3. Type something.', index: 3, headline: 'Type something.' },
  ],
};

const MULTI_DIALOG: UiDialogMessage = {
  type: 'uiDialog',
  id: 'req-2',
  kind: 'multiSelect',
  question: 'Which files should I touch?',
  options: [
    { raw: '1. Router — Rewrite the routes.', index: 1, headline: 'Router', description: 'Rewrite the routes.' },
    { raw: '2. Models — Convert the models.', index: 2, headline: 'Models', description: 'Convert the models.' },
    { raw: '3. Tests — Update the fixtures.', index: 3, headline: 'Tests', description: 'Update the fixtures.' },
  ],
  instructions: 'Enter the numbers of all that apply.',
};

/**
 * The follow-up behind a sender's "Type something." row: the answer is prose,
 * and the option list the sender repeats is reference material, not a choice.
 */
const TEXT_DIALOG: UiDialogMessage = {
  type: 'uiDialog',
  id: 'req-3',
  kind: 'text',
  question: 'How should I handle it?',
  header: 'REST API file',
  options: [
    { raw: '1. Keep — Leave it untouched.', index: 1, headline: 'Keep', description: 'Leave it untouched.' },
    { raw: '2. Rewrite — Replace it.', index: 2, headline: 'Rewrite', description: 'Replace it.' },
  ],
  instructions: 'Type your answer:',
};

/** Add a card to the store and render it. */
function renderCard(dialog: UiDialogMessage) {
  useChatStore.getState().addQuestionCard(dialog);
  const card = currentCard(dialog.id);
  const view = render(<QuestionCard item={card} />);
  // Re-render with the latest store state after an interaction.
  const rerender = () => view.rerender(<QuestionCard item={currentCard(dialog.id)} />);
  return { ...view, rerender };
}

function currentCard(id: string): QuestionCardItem {
  const found = useChatStore
    .getState()
    .items.find((i): i is QuestionCardItem => i.itemKind === 'question' && i.id === id);
  if (!found) throw new Error(`no question card with id ${id}`);
  return found;
}

const answers = () => useChatStore.getState().pendingDialogAnswers;

beforeEach(() => {
  useChatStore.setState({ items: [], pendingDialogAnswers: [] });
});

// ── Rendering ────────────────────────────────────────────────────────────────

describe('QuestionCard — rendering', () => {
  it('shows the question, the chip and every option with its explanation', () => {
    renderCard(SELECT_DIALOG);

    expect(screen.getByText(/FastAPI stub but the API is built on aiohttp/)).toBeInTheDocument();
    expect(screen.getByText('REST API file')).toBeInTheDocument();

    // Full text for every option — the thing a quick pick row could not do.
    expect(screen.getByText('Keep the stub')).toBeInTheDocument();
    expect(screen.getByText('Leave it untouched and document the mismatch.')).toBeInTheDocument();
    expect(screen.getByText('Rewrite for aiohttp')).toBeInTheDocument();
    expect(screen.getByText('Replace the FastAPI stub with real aiohttp patterns.')).toBeInTheDocument();
    expect(screen.getByText('Type something.')).toBeInTheDocument();
  });

  it('numbers rows from the sender\'s own index', () => {
    renderCard(SELECT_DIALOG);
    // The sender talks in option numbers, so the displayed numbering must match.
    expect(screen.getByText('1.')).toBeInTheDocument();
    expect(screen.getByText('2.')).toBeInTheDocument();
    expect(screen.getByText('3.')).toBeInTheDocument();
  });

  it('exposes the card as a labelled group', () => {
    renderCard(SELECT_DIALOG);
    expect(screen.getByRole('group', { name: 'Question: REST API file' })).toBeInTheDocument();
  });

  it('collapses a preview by default and expands it in place', () => {
    renderCard(SELECT_DIALOG);

    const toggle = screen.getByRole('button', { name: /Show preview/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/web\.json_response/)).not.toBeInTheDocument();

    fireEvent.click(toggle);

    expect(screen.getByRole('button', { name: /Hide preview/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/web\.json_response/)).toBeInTheDocument();
  });

  it('shows a preview toggle only for options that have one', () => {
    renderCard(SELECT_DIALOG);
    // Only option 2 carries a preview in the fixture.
    expect(screen.getAllByRole('button', { name: /Show preview/ })).toHaveLength(1);
  });

  it('does not render raw HTML from an extension-authored preview', () => {
    // A preview is authored outside the webview, so it goes through the shared
    // markdown renderer's skipHtml guard. Markdown.test.tsx pins that guarantee on
    // the component; this pins that the card actually routes previews through it.
    const { container } = renderCard({
      ...SELECT_DIALOG,
      id: 'req-html',
      options: [
        {
          raw: '1. Risky — Has a preview.',
          index: 1,
          headline: 'Risky',
          description: 'Has a preview.',
          preview: '<img src=x onerror="alert(1)">',
        },
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: /Show preview/ }));

    expect(container.querySelector('img')).toBeNull();
    expect(container.innerHTML).not.toContain('onerror');
  });
});

// ── Single choice ────────────────────────────────────────────────────────────

describe('QuestionCard — single choice', () => {
  it('answers with the option\'s raw string on click', () => {
    renderCard(SELECT_DIALOG);

    fireEvent.click(screen.getByText('Rewrite for aiohttp'));

    // Byte-for-byte: the sender parses its own encoding back out of this.
    expect(answers()).toEqual([
      { id: 'req-1', value: '2. Rewrite for aiohttp — Replace the FastAPI stub with real aiohttp patterns.' },
    ]);
  });

  it('answers with the sentinel option verbatim', () => {
    renderCard(SELECT_DIALOG);

    // "Type something." is a sentinel: the sender responds with a second `input`
    // request for the free text, so the card must not shortcut it.
    fireEvent.click(screen.getByText('Type something.'));

    expect(answers()).toEqual([{ id: 'req-1', value: '3. Type something.' }]);
  });

  it('cannot be answered twice', () => {
    const { rerender } = renderCard(SELECT_DIALOG);

    fireEvent.click(screen.getByText('Keep the stub'));
    rerender();

    // The options are gone once answered, so a second answer is unreachable.
    expect(screen.queryByText('Rewrite for aiohttp')).not.toBeInTheDocument();
    expect(answers()).toHaveLength(1);
  });

  it('offers no Submit button — a click is the answer', () => {
    renderCard(SELECT_DIALOG);
    expect(screen.queryByRole('button', { name: /Submit/ })).not.toBeInTheDocument();
  });
});

// ── Multiple choice ──────────────────────────────────────────────────────────

describe('QuestionCard — multiple choice', () => {
  it('renders checkboxes and the sender\'s instructions', () => {
    renderCard(MULTI_DIALOG);

    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.getByText('Enter the numbers of all that apply.')).toBeInTheDocument();
  });

  it('accumulates ticks and submits bare comma-separated indices', () => {
    const { rerender } = renderCard(MULTI_DIALOG);

    const boxes = screen.getAllByRole('checkbox');
    fireEvent.click(boxes[0]);
    rerender();
    fireEvent.click(boxes[2]);
    rerender();

    // Ticks are visible before submitting — nothing is sent yet.
    expect(answers()).toHaveLength(0);
    expect(screen.getAllByRole('checkbox')[0]).toBeChecked();
    expect(screen.getAllByRole('checkbox')[2]).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));

    // Indices, never labels: one unparseable token makes the sender keep the
    // entire reply as free text.
    expect(answers()).toEqual([{ id: 'req-2', value: '1,3' }]);
  });

  it('unticks an option', () => {
    const { rerender } = renderCard(MULTI_DIALOG);

    const box = screen.getAllByRole('checkbox')[1];
    fireEvent.click(box);
    rerender();
    expect(screen.getAllByRole('checkbox')[1]).toBeChecked();

    fireEvent.click(screen.getAllByRole('checkbox')[1]);
    rerender();
    expect(screen.getAllByRole('checkbox')[1]).not.toBeChecked();
  });

  it('shows the running count on the Submit button', () => {
    const { rerender } = renderCard(MULTI_DIALOG);

    expect(screen.getByRole('button', { name: 'Submit' })).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    rerender();

    expect(screen.getByRole('button', { name: 'Submit (1)' })).toBeInTheDocument();
  });

  it('submits an empty answer when nothing is ticked', () => {
    renderCard(MULTI_DIALOG);

    // Enabled on purpose: the sender reads an empty reply as "none of these".
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    expect(answers()).toEqual([{ id: 'req-2', value: '' }]);
  });

  it('disables an option the sender did not number', () => {
    // Without an index there is no token that identifies the option, so it can be
    // shown but not selected.
    renderCard({
      ...MULTI_DIALOG,
      id: 'req-3',
      options: [
        { raw: '1. Router — Rewrite.', index: 1, headline: 'Router', description: 'Rewrite.' },
        { raw: 'Unnumbered — No index.', headline: 'Unnumbered', description: 'No index.' },
      ],
    });

    const boxes = screen.getAllByRole('checkbox');
    expect(boxes[0]).toBeEnabled();
    expect(boxes[1]).toBeDisabled();
  });
});

// ── A written answer ─────────────────────────────────────────────────────────

describe('QuestionCard — a written answer', () => {
  it('offers a text field, not a choice', () => {
    renderCard(TEXT_DIALOG);

    expect(screen.getByRole('textbox', { name: 'Your answer' })).toBeInTheDocument();
    // The sender wants prose: checkboxes would make it read the reply as free
    // text anyway, and the answer would be lost.
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByText('Type your answer:')).toBeInTheDocument();
  });

  it('keeps Submit disabled until there is something to send', () => {
    const { rerender } = renderCard(TEXT_DIALOG);

    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();

    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'my own answer' },
    });
    rerender();

    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();
  });

  it('sends the typed text verbatim', () => {
    const { rerender } = renderCard(TEXT_DIALOG);

    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'my own answer' },
    });
    rerender();

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

    // The text is the answer itself: not reformatted, not relabelled.
    expect(answers()).toEqual([{ id: 'req-3', value: 'my own answer' }]);
  });

  it('sends on Enter and keeps the newline on Shift+Enter', () => {
    const { rerender } = renderCard(TEXT_DIALOG);
    const field = screen.getByRole('textbox', { name: 'Your answer' });

    fireEvent.change(field, { target: { value: 'my own answer' } });
    rerender();

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Your answer' }), {
      key: 'Enter',
      shiftKey: true,
    });
    expect(answers()).toHaveLength(0);

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Your answer' }), { key: 'Enter' });
    expect(answers()).toEqual([{ id: 'req-3', value: 'my own answer' }]);
  });

  it('keeps the repeated option list as reference, collapsed', () => {
    const { rerender } = renderCard(TEXT_DIALOG);

    // Nothing to pick — the list is there to consult while typing.
    expect(screen.queryByText('Leave it untouched.')).not.toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: /Show the options/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);
    rerender();

    expect(screen.getByText('Keep')).toBeInTheDocument();
    expect(screen.getByText('Leave it untouched.')).toBeInTheDocument();
    // Still not a choice: nothing about the list can be submitted.
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('keeps the reference list open when the card is re-mounted', () => {
    const { rerender, unmount } = renderCard(TEXT_DIALOG);

    fireEvent.click(screen.getByRole('button', { name: /Show the options/ }));
    rerender();

    // The transcript is virtualised: a row that scrolls out of view is
    // unmounted, and the list the user opened must not close under them.
    unmount();
    renderCard(TEXT_DIALOG);

    expect(screen.getByText('Leave it untouched.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Hide the options/ })).toBeInTheDocument();
  });

  it('records the answer in the transcript', () => {
    const { rerender } = renderCard(TEXT_DIALOG);

    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'my own answer' },
    });
    rerender();
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    rerender();

    expect(screen.getByText('my own answer')).toBeInTheDocument();
    expect(screen.getByText('Answered')).toBeInTheDocument();
    // The field is gone once answered.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('does not send while an IME composition is still open', () => {
    const { rerender } = renderCard(TEXT_DIALOG);

    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'привет' },
    });
    rerender();

    // Enter confirms an IME candidate window (Cyrillic, Japanese, …); it must
    // not send the answer.
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Your answer' }), {
      key: 'Enter',
      isComposing: true,
    });

    expect(answers()).toHaveLength(0);
  });

  it('keeps the half-typed answer when the card is re-mounted', () => {
    const { rerender, unmount } = renderCard(TEXT_DIALOG);

    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'half typed' },
    });
    rerender();

    // The transcript is virtualised: a row that scrolls out of view is
    // unmounted, so the draft cannot live in the component.
    unmount();
    renderCard(TEXT_DIALOG);

    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('half typed');
  });
});

// ── Multiple choice with own text ──

describe('QuestionCard — multiple choice with own text', () => {
  const WITH_TEXT: UiDialogMessage = {
    ...MULTI_DIALOG,
    id: 'req-7',
    allowsCustomText: true,
    instructions: undefined,
  };
  const field = () => screen.getByRole('textbox', { name: 'Your own answer (optional)' });

  it('offers an optional text field below the checkboxes, unfocused', () => {
    renderCard(WITH_TEXT);
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    // The checkboxes are the main control; the field must not grab the caret.
    expect(field()).not.toHaveFocus();
  });

  it('has no field when the sender did not declare own text', () => {
    renderCard(MULTI_DIALOG);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('sends ticks and text together', () => {
    const { rerender } = renderCard(WITH_TEXT);
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    rerender();
    fireEvent.change(field(), { target: { value: 'and the README' } });
    rerender();

    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));

    expect(answers()).toEqual([{ id: 'req-7', value: '1; and the README' }]);
  });

  it('sends text alone', () => {
    const { rerender } = renderCard(WITH_TEXT);
    fireEvent.change(field(), { target: { value: 'none of these' } });
    rerender();
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(answers()).toEqual([{ id: 'req-7', value: '; none of these' }]);
  });

  it('sends from the field on Enter, and adds a line on Shift+Enter', () => {
    const { rerender } = renderCard(WITH_TEXT);
    fireEvent.change(field(), { target: { value: 'x' } });
    rerender();

    fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true });
    expect(answers()).toHaveLength(0);
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(answers()).toEqual([{ id: 'req-7', value: '; x' }]);
  });

  it('does not send on the Enter that confirms an IME candidate', () => {
    const { rerender } = renderCard(WITH_TEXT);
    fireEvent.change(field(), { target: { value: 'こんにちは' } });
    rerender();
    fireEvent.keyDown(field(), { key: 'Enter', isComposing: true });
    expect(answers()).toHaveLength(0);
  });

  it('records the ticked rows and the text', () => {
    const { rerender } = renderCard(WITH_TEXT);
    fireEvent.click(screen.getAllByRole('checkbox')[2]);
    rerender();
    fireEvent.change(field(), { target: { value: 'plus the docs' } });
    rerender();
    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
    rerender();

    expect(screen.getByText('Tests')).toBeInTheDocument();
    expect(screen.getByText('plus the docs')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('does not claim nothing was selected when only text was sent', () => {
    const { rerender } = renderCard(WITH_TEXT);
    fireEvent.change(field(), { target: { value: 'my own' } });
    rerender();
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    rerender();

    expect(screen.getByText('my own')).toBeInTheDocument();
    expect(screen.queryByText('No options were selected.')).not.toBeInTheDocument();
  });
});

// ── Dismissal ────────────────────────────────────────────────────────────────

describe('QuestionCard — dismissal', () => {
  it('sends a cancellation from the Dismiss button', () => {
    renderCard(SELECT_DIALOG);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

    expect(answers()).toEqual([{ id: 'req-1', cancelled: true }]);
  });

  it('offers Dismiss on a multiple-choice card too', () => {
    renderCard(MULTI_DIALOG);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(answers()).toEqual([{ id: 'req-2', cancelled: true }]);
  });

  it('offers Dismiss on a free-text card too', () => {
    renderCard(TEXT_DIALOG);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(answers()).toEqual([{ id: 'req-3', cancelled: true }]);
  });
});

// ── The settled record ───────────────────────────────────────────────────────

describe('QuestionCard — settled record', () => {
  it('keeps the question and the chosen row, hiding the rest', () => {
    const { rerender } = renderCard(SELECT_DIALOG);

    fireEvent.click(screen.getByText('Rewrite for aiohttp'));
    rerender();

    // The question stays for context; the chosen option is marked.
    expect(screen.getByText(/FastAPI stub but the API is built on aiohttp/)).toBeInTheDocument();
    expect(screen.getByText('Rewrite for aiohttp')).toBeInTheDocument();
    expect(screen.getByText('Answered')).toBeInTheDocument();
    // The unchosen options are collapsed away.
    expect(screen.queryByText('Keep the stub')).not.toBeInTheDocument();
  });

  it('reveals the other options on request', () => {
    const { rerender } = renderCard(SELECT_DIALOG);

    fireEvent.click(screen.getByText('Rewrite for aiohttp'));
    rerender();

    const more = screen.getByRole('button', { name: /Show all options/ });
    expect(more).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(more);
    rerender();

    expect(screen.getByText('Keep the stub')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Hide other options/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('marks every chosen row on a multiple-choice card', () => {
    const { rerender } = renderCard(MULTI_DIALOG);

    const boxes = screen.getAllByRole('checkbox');
    fireEvent.click(boxes[0]);
    rerender();
    fireEvent.click(screen.getAllByRole('checkbox')[2]);
    rerender();
    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
    rerender();

    expect(screen.getByText('Router')).toBeInTheDocument();
    expect(screen.getByText('Tests')).toBeInTheDocument();
    expect(screen.queryByText('Models')).not.toBeInTheDocument();
    // No live controls remain.
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });

  it('says so when a multiple choice was submitted empty', () => {
    const { rerender } = renderCard(MULTI_DIALOG);

    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    rerender();

    expect(screen.getByText('No options were selected.')).toBeInTheDocument();
  });

  it('records a dismissal', () => {
    const { rerender } = renderCard(SELECT_DIALOG);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    rerender();

    expect(screen.getByText('Dismissed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });

  it('explains a card the host withdrew', () => {
    const { rerender } = renderCard(SELECT_DIALOG);

    useChatStore.getState().withdrawQuestionCard('req-1', 'timeout');
    rerender();

    expect(screen.getByText('Expired')).toBeInTheDocument();
    expect(screen.getByText('This question expired before it was answered.')).toBeInTheDocument();
    // Nothing was sent: the host had already answered pi.
    expect(answers()).toHaveLength(0);
    // And there is nothing left to click.
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });

  it('names the reason for a session-reset withdrawal', () => {
    const { rerender } = renderCard(SELECT_DIALOG);
    useChatStore.getState().withdrawQuestionCard('req-1', 'sessionReset');
    rerender();
    expect(
      screen.getByText('This question was cancelled when the session was replaced.'),
    ).toBeInTheDocument();
  });

  it('names the reason for an agent-stopped withdrawal', () => {
    const { rerender } = renderCard(SELECT_DIALOG);
    useChatStore.getState().withdrawQuestionCard('req-1', 'agentStopped');
    rerender();
    expect(
      screen.getByText('This question was cancelled because the agent stopped.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Expired')).toBeInTheDocument();
  });

  it('names the reason for a withdrawal answered on the phone', () => {
    const { rerender } = renderCard(SELECT_DIALOG);
    useChatStore.getState().withdrawQuestionCard('req-1', 'answeredElsewhere');
    rerender();
    expect(screen.getByText('This question was answered on your phone.')).toBeInTheDocument();
    // Nothing was sent: the phone's answer already settled the request.
    expect(answers()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });

  it('does not offer to expand when there is nothing more to show', () => {
    // A single-option card has no "other options" to reveal.
    const { rerender } = renderCard({
      ...SELECT_DIALOG,
      id: 'req-4',
      options: [{ raw: '1. Only — The only one.', index: 1, headline: 'Only', description: 'The only one.' }],
    });

    fireEvent.click(screen.getByText('Only'));
    rerender();

    expect(screen.queryByRole('button', { name: /Show all options/ })).not.toBeInTheDocument();
  });
});

// ── Two cards at once ────────────────────────────────────────────────────────

describe('QuestionCard — queued questions', () => {
  it('answers each card independently', () => {
    useChatStore.getState().addQuestionCard(SELECT_DIALOG);
    useChatStore.getState().addQuestionCard(MULTI_DIALOG);

    const { container } = render(
      <>
        <QuestionCard item={currentCard('req-1')} />
        <QuestionCard item={currentCard('req-2')} />
      </>,
    );

    const [first, second] = Array.from(
      container.querySelectorAll<HTMLElement>('.question-card'),
    );

    fireEvent.click(within(first).getByText('Keep the stub'));
    fireEvent.click(within(second).getByRole('button', { name: 'Dismiss' }));

    expect(answers()).toEqual([
      { id: 'req-1', value: '1. Keep the stub — Leave it untouched and document the mismatch.' },
      { id: 'req-2', cancelled: true },
    ]);
  });
});

describe('the note of a card answered elsewhere', () => {
  it('names the other surface: a phone in VS Code; VS Code or another phone on a phone', () => {
    expect(withdrawnLabel('answeredElsewhere', false)).toBe('This question was answered on your phone.');
    expect(withdrawnLabel('answeredElsewhere', true)).toBe(
      'This question was answered in VS Code or on another phone.',
    );
  });

  it('says an answer that came second was not used, in each surface\'s words', () => {
    expect(withdrawnLabel('alreadyAnswered', false)).toBe(
      'This question had already been answered on your phone — your answer was not used.',
    );
    expect(withdrawnLabel('alreadyAnswered', true)).toBe(
      'This question had already been answered in VS Code or on another phone — your answer was not used.',
    );
  });

  it('says the same on both surfaces for every other reason', () => {
    for (const reason of ['timeout', 'sessionReset', 'agentStopped'] as const) {
      expect(withdrawnLabel(reason, true)).toBe(withdrawnLabel(reason, false));
    }
  });
});

describe('a card whose answer the phone could not send', () => {
  it('is open again, says why, and can be answered again', () => {
    const view = renderCard(MULTI_DIALOG);
    fireEvent.click(screen.getByRole('checkbox', { name: /Router/ }));
    view.rerender();
    fireEvent.click(screen.getByRole('button', { name: /Submit/i }));
    view.rerender();
    expect(currentCard('req-2').status).toBe('answered');

    // The phone's channel could not hand the answer to the computer.
    useChatStore.getState().reopenQuestionCard('req-2');
    view.rerender();

    expect(currentCard('req-2').status).toBe('open');
    expect(screen.getByRole('alert').textContent).toContain('Your answer was not sent');
    // What was picked is still picked: one tap sends it again.
    expect(currentCard('req-2').selected).toEqual([1]);
    fireEvent.click(screen.getByRole('button', { name: /Submit/i }));
    view.rerender();
    expect(currentCard('req-2').status).toBe('answered');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(answers()).toHaveLength(2);
  });

  it('stays closed when the host took it back', () => {
    renderCard(SELECT_DIALOG);
    useChatStore.getState().withdrawQuestionCard('req-1', 'answeredElsewhere');

    useChatStore.getState().reopenQuestionCard('req-1');

    expect(currentCard('req-1').status).toBe('withdrawn');
  });
});

// ── Stage 5 of Remote Control: every question on every surface ──────────────

/** bash-restrictions' permission prompt, as the host draws it (exact text). */
const PERMISSION_DIALOG: UiDialogMessage = {
  type: 'uiDialog',
  id: 'perm',
  kind: 'select',
  question: 'Bash restriction\n\n  rm -rf build/*_tmp && ls *.log',
  options: [
    { raw: 'Allow once', headline: 'Allow once' },
    { raw: 'Deny', headline: 'Deny' },
    { raw: 'Deny & suggest alternative', headline: 'Deny & suggest alternative' },
  ],
  plainText: true,
};

const CONFIRM_DIALOG: UiDialogMessage = {
  type: 'uiDialog',
  id: 'conf',
  kind: 'confirm',
  question: 'Clear session?\n\nAll messages will be lost.',
  options: [],
  plainText: true,
};

const EDITOR_DIALOG: UiDialogMessage = {
  type: 'uiDialog',
  id: 'ed',
  kind: 'editor',
  question: 'Edit the plan',
  options: [],
  plainText: true,
  prefill: 'step 1\nstep 2',
};

const PLAIN_INPUT_DIALOG: UiDialogMessage = {
  type: 'uiDialog',
  id: 'plain',
  kind: 'text',
  question: 'Suggest an alternative approach',
  options: [],
  plainText: true,
  placeholder: 'e.g. "read the file instead"',
};

describe('QuestionCard — a question that is exact text', () => {
  it('shows the command as it is, not as markdown', () => {
    const { container } = renderCard(PERMISSION_DIALOG);
    const code = container.querySelector('.question-card__plain-code');
    // `*_tmp && ls *` would be emphasis in markdown — here it is the command.
    expect(code?.textContent).toBe('rm -rf build/*_tmp && ls *.log');
    expect(container.querySelector('.question-card__question em')).toBeNull();
    expect(screen.getByText('Bash restriction')).toBeInTheDocument();
    expect(screen.queryByText(/Shortened by the extension/)).not.toBeInTheDocument();
  });

  it('says so when the extension that asked shortened the command', () => {
    renderCard({ ...PERMISSION_DIALOG, question: `Bash restriction\n\n  ${'x'.repeat(500)}…` });
    expect(screen.getByText(/Shortened by the extension that asked/)).toBeInTheDocument();
  });

  it('still answers with the option exactly as pi sent it', () => {
    renderCard(PERMISSION_DIALOG);
    fireEvent.click(screen.getByRole('button', { name: /Allow once/ }));
    expect(answers()).toEqual([{ id: 'perm', value: 'Allow once' }]);
  });

  it('splits exact text into paragraphs and indented code', () => {
    expect(plainBlocks('Title\n\n    a  b\n    c\n\nAfter * all')).toEqual([
      { code: false, text: 'Title' },
      // The shared indentation goes; the spacing inside the line stays.
      { code: true, text: 'a  b\nc' },
      { code: false, text: 'After * all' },
    ]);
    expect(plainBlocks('one\n  two')).toEqual([
      { code: false, text: 'one' },
      { code: true, text: 'two' },
    ]);
  });
});

describe('QuestionCard — Yes or No', () => {
  it('answers Yes and No with confirmed, and offers nothing else', () => {
    renderCard(CONFIRM_DIALOG);
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    expect(answers()).toEqual([{ id: 'conf', confirmed: false }]);
    // Answered once: a second click sends nothing.
    useChatStore.getState().answerQuestionConfirm('conf', true);
    expect(answers()).toHaveLength(1);
  });

  it('keeps Yes in the record', () => {
    const { rerender } = renderCard(CONFIRM_DIALOG);
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    rerender();
    expect(screen.getByText('Answered')).toBeInTheDocument();
    expect(screen.getByText('Yes')).toBeInTheDocument();
  });
});

describe('QuestionCard — a text to edit', () => {
  it('starts with the sender\'s text, and sends it edited', () => {
    const { rerender } = renderCard(EDITOR_DIALOG);
    const field = screen.getByRole('textbox', { name: 'The text to edit' }) as HTMLTextAreaElement;
    expect(field.value).toBe('step 1\nstep 2');

    fireEvent.change(field, { target: { value: 'step 1\nstep 2\nstep 3' } });
    rerender();
    // Enter is a new line in a text of many lines, never Submit.
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'The text to edit' }), { key: 'Enter' });
    expect(answers()).toEqual([]);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'The text to edit' }), { key: 'Enter', ctrlKey: true });
    expect(answers()).toEqual([{ id: 'ed', value: 'step 1\nstep 2\nstep 3' }]);
  });

  it('sends an empty text, as VS Code\'s own editor would', () => {
    const { rerender } = renderCard(EDITOR_DIALOG);
    fireEvent.change(screen.getByRole('textbox', { name: 'The text to edit' }), { target: { value: '' } });
    rerender();
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(answers()).toEqual([{ id: 'ed', value: '' }]);
  });

  it('will not send a text longer than the host takes, and says why', () => {
    renderCard({ ...EDITOR_DIALOG, prefill: 'x'.repeat(MAX_EDITOR_ANSWER_CHARS + 1) });
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/more than can be sent from here/);
  });
});

describe('QuestionCard — a plain input', () => {
  it('shows the sender\'s placeholder and takes an empty answer', () => {
    renderCard(PLAIN_INPUT_DIALOG);
    const field = screen.getByRole('textbox', { name: 'Your answer' });
    expect(field).toHaveAttribute('placeholder', 'e.g. "read the file instead"');
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(answers()).toEqual([{ id: 'plain', value: '' }]);
  });
});

describe('QuestionCard — the time left', () => {
  it('counts down to pi\'s deadline, and says when it has passed', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
      renderCard({ ...PERMISSION_DIALOG, expiresAt: Date.now() + 300_000 });
      expect(screen.getByText('5:00 left')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(61_000); });
      expect(screen.getByText('3:59 left')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(240_000); });
      expect(screen.getByText('Time is up')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows no time when pi waits for ever', () => {
    const { container } = renderCard(PERMISSION_DIALOG);
    expect(container.querySelector('.question-card__countdown')).toBeNull();
  });

  it('writes the time as minutes and seconds, hours from an hour up', () => {
    expect(formatTimeLeft(300_000)).toBe('5:00');
    expect(formatTimeLeft(59_001)).toBe('1:00');
    expect(formatTimeLeft(3_725_000)).toBe('1:02:05');
    expect(formatTimeLeft(-5)).toBe('0:00');
  });
});

describe('QuestionCard — answered on another surface', () => {
  it('shows the option that was chosen elsewhere', () => {
    const { rerender, container } = renderCard(PERMISSION_DIALOG);
    useChatStore.getState().withdrawQuestionCard('perm', 'answeredElsewhere', { value: 'Deny' });
    rerender();
    expect(screen.getByText('Answered')).toBeInTheDocument();
    expect(container.querySelector('.question-card__option--chosen')).toHaveTextContent('Deny');
    expect(screen.getByRole('status')).toHaveTextContent(withdrawnLabel('answeredElsewhere'));
  });

  it('says a question was dismissed elsewhere, not answered', () => {
    const { rerender } = renderCard(CONFIRM_DIALOG);
    useChatStore.getState().withdrawQuestionCard('conf', 'answeredElsewhere', { cancelled: true });
    rerender();
    expect(screen.getByText('Dismissed')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(withdrawnLabel('answeredElsewhere', __WINGMAN_REMOTE__, true));
  });

  it('shows the answer that counts on a card whose own answer came second', () => {
    const { rerender, container } = renderCard(PERMISSION_DIALOG);
    fireEvent.click(screen.getByRole('button', { name: /Allow once/ }));
    useChatStore.getState().withdrawQuestionCard('perm', 'alreadyAnswered', { value: 'Deny' });
    rerender();
    expect(container.querySelector('.question-card__option--chosen')).toHaveTextContent('Deny');
    expect(screen.getByRole('status')).toHaveTextContent(/your answer was not used/);
  });

  it('words a dismissal elsewhere in each surface\'s own words', () => {
    expect(withdrawnLabel('answeredElsewhere', false, true)).toBe('This question was dismissed on your phone.');
    expect(withdrawnLabel('alreadyAnswered', true, true)).toBe(
      'This question had already been dismissed in VS Code or on another phone — your answer was not used.',
    );
  });
});

describe('QuestionCard — the record of an unnumbered option', () => {
  it('numbers a chosen option by its place among all the options', () => {
    const { rerender, container } = renderCard(PERMISSION_DIALOG);
    useChatStore.getState().withdrawQuestionCard('perm', 'answeredElsewhere', { value: 'Deny' });
    rerender();
    // Deny is the second option, whatever rows the record shows.
    expect(container.querySelector('.question-card__option--chosen')).toHaveTextContent('2. Deny');
    fireEvent.click(screen.getByRole('button', { name: /Show all options/ }));
    rerender();
    const rest = [...container.querySelectorAll('.question-card__option--muted')].map((e) => e.textContent);
    expect(rest).toEqual(['1. Allow once', '3. Deny & suggest alternative']);
  });

  it('says an empty text was sent rather than show an empty box', () => {
    const { rerender, container } = renderCard(PLAIN_INPUT_DIALOG);
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    rerender();
    expect(screen.getByText('An empty answer was sent.')).toBeInTheDocument();
    expect(container.querySelector('.question-card__answer-text')).toBeNull();
  });
});
