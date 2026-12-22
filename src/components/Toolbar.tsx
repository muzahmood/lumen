import { memo, type ReactNode, type RefObject } from 'react';
import { indentLess, indentMore } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import {
  Bold,
  Camera,
  CheckSquare,
  Code,
  Heading,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  ImagePlus,
  IndentDecrease,
  IndentIncrease,
  Italic,
  Link2,
  List,
  ListOrdered,
  MessageSquareQuote,
  Minus,
  MoreHorizontal,
  Paperclip,
  PenTool,
  Pi,
  Pilcrow,
  Quote,
  Redo2,
  Sigma,
  Strikethrough,
  Table,
  Undo2,
  Workflow,
  SquareChevronRight,
} from 'lucide-react';
import { insertLink, indentListItem, setHeading, toggleWrap } from '../lib/editorCommands';
import { ACTIONS, type EditorHost } from '../lib/editorExtensions';
import { isMac, modKey } from '../lib/utils';
import type { EditorHandle } from './Editor';
import { MenuButton } from './ui';

interface Props {
  host: RefObject<EditorHost>;
  editor: RefObject<EditorHandle | null>;
  compact?: boolean;
}

function Tool({ label, onRun, children, kbd }: { label: string; onRun: () => void; children: ReactNode; kbd?: string }) {
  return (
    <button
      type="button"
      className="tool"
      aria-label={label}
      data-tip={label}
      data-tip-kbd={kbd}
      // Keep focus (and the phone keyboard) in the editor; not on pointerdown, as WebKit then drops a tap's click.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onRun}
    >
      {children}
    </button>
  );
}

/**
 * Memoised: the note view redraws on every keystroke, and passes the same refs each time (read when a
 * tool is used), so the toolbar and its icons are drawn once rather than with every letter typed.
 */
export const Toolbar = memo(function Toolbar({ host, editor, compact }: Props) {
  const m = modKey();
  const v = (fn: (view: EditorView, host: EditorHost) => void) => () => {
    const view = editor.current?.view();
    if (view) fn(view, host.current);
  };
  const s = 17;

  const moreItems = () => [
    // On a phone, what its one row of tools has no room for.
    ...(compact
      ? [
          { label: 'Quote', icon: <Quote size={15} />, onSelect: v(ACTIONS.quote) },
          { label: 'Code block', icon: <Code size={15} />, onSelect: v(ACTIONS.code) },
          { separator: true },
        ]
      : []),
    // Away from a Mac, the key that's never taken by something else first (see STRIKE_KEYS in Editor.tsx).
    { label: 'Strikethrough', icon: <Strikethrough size={15} />, keys: isMac() ? `${m} Shift X` : 'Alt Shift 5', onSelect: v((x) => toggleWrap(x, '~~')) },
    { label: 'Callout', icon: <MessageSquareQuote size={15} />, onSelect: v(ACTIONS.callout) },
    { label: 'Collapsible section', icon: <SquareChevronRight size={15} />, onSelect: v(ACTIONS.toggle) },
    { label: 'Inline math', icon: <Pi size={15} />, hint: '$x$', onSelect: v(ACTIONS.inlineMath) },
    { label: 'Math block', icon: <Sigma size={15} />, hint: '$$', onSelect: v(ACTIONS.mathBlock) },
    { label: 'Divider', icon: <Minus size={15} />, onSelect: v(ACTIONS.divider) },
    { label: 'Footnote', icon: <Pilcrow size={15} />, onSelect: v(ACTIONS.footnote) },
    { separator: true },
    { label: 'Attach a file', icon: <Paperclip size={15} />, onSelect: v(ACTIONS.file) },
    ...(compact ? [] : [{ label: 'Take a photo', icon: <Camera size={15} />, onSelect: v(ACTIONS.photo) }]),
  ];

  const headingItems = [
    { label: 'Heading 1', icon: <Heading1 size={15} />, hint: '#', onSelect: v(ACTIONS.heading1) },
    { label: 'Heading 2', icon: <Heading2 size={15} />, hint: '##', onSelect: v(ACTIONS.heading2) },
    { label: 'Heading 3', icon: <Heading3 size={15} />, hint: '###', onSelect: v(ACTIONS.heading3) },
    { label: 'Normal text', icon: <Pilcrow size={15} />, onSelect: v((x) => setHeading(x, 0)) },
  ];

  return (
    <div className={`dock${compact ? ' is-compact' : ''}`} role="toolbar" aria-label="Formatting">
      <div className="dock-tools">
        {compact && (
          <>
            <Tool label="Undo" onRun={() => editor.current?.undo()}>
              <Undo2 size={s} />
            </Tool>
            <Tool label="Redo" onRun={() => editor.current?.redo()}>
              <Redo2 size={s} />
            </Tool>
            <span className="dock-sep" />
          </>
        )}
        <MenuButton label="Text style" icon={<Heading size={s} />} items={headingItems} align="start" className="tool" />
        <Tool label="Bold" kbd={`${m} B`} onRun={v((x) => toggleWrap(x, '**'))}>
          <Bold size={s} />
        </Tool>
        <Tool label="Italic" kbd={`${m} I`} onRun={v((x) => toggleWrap(x, '*'))}>
          <Italic size={s} />
        </Tool>
        <Tool label="Highlight" kbd={`${m} Shift H`} onRun={v((x) => toggleWrap(x, '=='))}>
          <Highlighter size={s} />
        </Tool>
        <span className="dock-sep" />
        <Tool label="Checklist" onRun={v(ACTIONS.task)}>
          <CheckSquare size={s} />
        </Tool>
        <Tool label="Bulleted list" onRun={v(ACTIONS.bullet)}>
          <List size={s} />
        </Tool>
        <Tool label="Numbered list" onRun={v(ACTIONS.number)}>
          <ListOrdered size={s} />
        </Tool>
        {!compact && (
          <Tool label="Quote" onRun={v(ACTIONS.quote)}>
            <Quote size={s} />
          </Tool>
        )}
        <span className="dock-sep" />
        {compact && (
          // A phone's keyboard has no Tab: these are how a list item goes in under another, and back out.
          <>
            <Tool label="Move out" onRun={v((x) => indentListItem(x, -1) || indentLess(x))}>
              <IndentDecrease size={s} />
            </Tool>
            <Tool label="Move in" onRun={v((x) => indentListItem(x, 1) || indentMore(x))}>
              <IndentIncrease size={s} />
            </Tool>
            <span className="dock-sep" />
          </>
        )}
        <Tool label="Link" kbd={`${m} Shift K`} onRun={v(insertLink)}>
          <Link2 size={s} />
        </Tool>
        <Tool label="Image" onRun={v(ACTIONS.image)}>
          <ImagePlus size={s} />
        </Tool>
        {compact && (
          <Tool label="Take a photo" onRun={v(ACTIONS.photo)}>
            <Camera size={s} />
          </Tool>
        )}
        <Tool label="Drawing" onRun={v(ACTIONS.drawing)}>
          <PenTool size={s} />
        </Tool>
        <Tool label="Diagram" onRun={v(ACTIONS.diagram)}>
          <Workflow size={s} />
        </Tool>
        <Tool label="Table" onRun={v(ACTIONS.table)}>
          <Table size={s} />
        </Tool>
        {!compact && (
          <Tool label="Code block" onRun={v(ACTIONS.code)}>
            <Code size={s} />
          </Tool>
        )}
      </div>
      <span className="dock-sep" />
      <MenuButton label="More formatting" icon={<MoreHorizontal size={s} />} items={moreItems} align="end" className="tool" />
    </div>
  );
});
