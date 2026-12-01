import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Button } from './Button.jsx';
import { Dialog } from './Dialog.jsx';
import { SegmentedControl, TextInput } from './inputs.jsx';
import { Field } from './Field.jsx';
import { Tabs } from './layout.jsx';
import { DropdownMenu, MenuItem, MenuSeparator, Popover, Submenu } from './overlay.jsx';

const inRouter = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);

function Menu({ onEdit = () => {}, onDelete = () => {}, onMove = () => {} }) {
  return (
    <DropdownMenu label="Row actions" trigger={<Button>Actions</Button>}>
      <MenuItem onSelect={onEdit}>Edit</MenuItem>
      <MenuItem onSelect={() => {}}>Duplicate</MenuItem>
      <MenuItem disabled onSelect={() => {}}>
        Archive
      </MenuItem>
      <Submenu label="Move to">
        <MenuItem onSelect={() => onMove('equity')}>Equity</MenuItem>
        <MenuItem onSelect={() => onMove('debt')}>Debt</MenuItem>
      </Submenu>
      <MenuSeparator />
      <MenuItem danger onSelect={onDelete}>
        Delete
      </MenuItem>
    </DropdownMenu>
  );
}

describe('DropdownMenu keyboard', () => {
  it('opens with Enter on the first item and walks with the arrows, skipping disabled items and wrapping', async () => {
    const user = userEvent.setup();
    inRouter(<Menu />);
    const trigger = screen.getByRole('button', { name: 'Actions' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menu', { name: 'Row actions' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Duplicate' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Move to' })).toHaveFocus(); // Archive is disabled
    await user.keyboard('{End}');
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveFocus();
    await user.keyboard('{Home}');
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
  });

  it('opens with ArrowDown and ArrowUp, and jumps by first letter', async () => {
    const user = userEvent.setup();
    inRouter(<Menu />);
    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    await user.keyboard('{ArrowUp}');
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
    await user.keyboard('d');
    expect(screen.getByRole('menuitem', { name: 'Duplicate' })).toHaveFocus();
    await user.keyboard('d');
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveFocus();
  });

  it('chooses with Enter, closes, and returns focus to the trigger; Escape does the same without choosing', async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn();
    inRouter(<Menu onEdit={onEdit} />);
    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await user.keyboard('{Enter}{ArrowDown}{Escape}');
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('opens a submenu with Right, closes it with Left, and a choice inside closes everything', async () => {
    const user = userEvent.setup();
    const onMove = vi.fn();
    inRouter(<Menu onMove={onMove} />);
    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    await user.keyboard('{Enter}{ArrowDown}{ArrowDown}');
    const parent = screen.getByRole('menuitem', { name: 'Move to' });
    expect(parent).toHaveFocus();
    expect(parent).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard('{ArrowRight}');
    expect(parent).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menuitem', { name: 'Equity' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Debt' })).toHaveFocus();
    // The arrows stay inside the submenu.
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Equity' })).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(screen.queryByRole('menuitem', { name: 'Equity' })).not.toBeInTheDocument();
    expect(parent).toHaveFocus();
    expect(screen.getByRole('menu', { name: 'Row actions' })).toBeInTheDocument();

    await user.keyboard('{ArrowRight}{ArrowDown}{Enter}');
    expect(onMove).toHaveBeenCalledWith('debt');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes on a press outside without moving focus back', async () => {
    const user = userEvent.setup();
    inRouter(
      <>
        <Menu />
        <button type="button">Elsewhere</button>
      </>,
    );
    await user.click(screen.getByRole('button', { name: 'Actions' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Elsewhere' }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus();
  });
});

describe('Popover keyboard', () => {
  const Columns = () => (
    <>
      <Popover label="Choose columns" trigger={<Button>Columns</Button>}>
        {({ close }) => (
          <>
            <input aria-label="First" />
            <input aria-label="Second" data-autofocus="" />
            <Button onClick={close}>Done</Button>
          </>
        )}
      </Popover>
      <button type="button">After</button>
    </>
  );

  it('opens on the marked control, and Escape closes it and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    render(<Columns />);
    const trigger = screen.getByRole('button', { name: 'Columns' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('dialog', { name: 'Choose columns' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Second' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes through its own close() with focus back on the trigger, and when focus tabs out of it', async () => {
    const user = userEvent.setup();
    render(<Columns />);
    const trigger = screen.getByRole('button', { name: 'Columns' });
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(screen.getByRole('textbox', { name: 'Second' })).toHaveFocus();
    await user.tab(); // Done
    await user.tab(); // out of the panel
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Tabs keyboard', () => {
  function Demo() {
    const [tab, setTab] = useState('lots');
    return (
      <Tabs
        label="Account"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'lots', label: 'Tax lots' },
          { id: 'income', label: 'Income', count: 4 },
          { id: 'documents', label: 'Documents' },
        ]}
      />
    );
  }

  it('has one tab stop, moves and selects with the arrows, wraps, and jumps with Home and End', async () => {
    const user = userEvent.setup();
    render(<Demo />);
    const list = screen.getByRole('tablist', { name: 'Account' });
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');

    await user.tab();
    expect(tabs[0]).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: /Income/ })).toHaveFocus();
    expect(screen.getByRole('tab', { name: /Income/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Tax lots' })).toHaveAttribute('tabindex', '-1');
    await user.keyboard('{End}');
    expect(screen.getByRole('tab', { name: 'Documents' })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Tax lots' })).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Documents' })).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Home}');
    expect(screen.getByRole('tab', { name: 'Tax lots' })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('SegmentedControl keyboard', () => {
  function Demo() {
    const [range, setRange] = useState('1y');
    return (
      <Field label="Range">
        <SegmentedControl
          value={range}
          onChange={setRange}
          options={[
            { value: '6m', label: '6M' },
            { value: '1y', label: '1Y' },
            { value: '3y', label: '3Y', disabled: true },
            { value: 'all', label: 'All' },
          ]}
        />
      </Field>
    );
  }

  it('is a radio group named by its field, with one tab stop and arrow keys that skip disabled options', async () => {
    const user = userEvent.setup();
    render(<Demo />);
    const group = screen.getByRole('radiogroup', { name: 'Range' });
    expect(within(group).getByRole('radio', { name: '1Y' })).toBeChecked();
    expect(within(group).getAllByRole('radio').map((radio) => radio.tabIndex)).toEqual([-1, 0, -1, -1]);

    await user.tab();
    expect(screen.getByRole('radio', { name: '1Y' })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: 'All' })).toHaveFocus(); // 3Y is disabled
    expect(screen.getByRole('radio', { name: 'All' })).toBeChecked();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: '6M' })).toBeChecked();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('radio', { name: 'All' })).toBeChecked();
    await user.keyboard('{Home}');
    expect(screen.getByRole('radio', { name: '6M' })).toBeChecked();
    await user.keyboard('{End}');
    expect(screen.getByRole('radio', { name: 'All' })).toHaveFocus();
  });
});

describe('Dialog focus', () => {
  function Demo({ onClose = () => {} }) {
    const [open, setOpen] = useState(false);
    const close = () => {
      setOpen(false);
      onClose();
    };
    return (
      <>
        <Button onClick={() => setOpen(true)}>Post accruals</Button>
        <button type="button">Outside</button>
        <Dialog
          open={open}
          onClose={close}
          title="Post accruals"
          description="Interest and fees up to the posting date."
          footer={
            <>
              <Button variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button variant="primary" onClick={close}>
                Post
              </Button>
            </>
          }
        >
          <Field label="Posting date">
            <TextInput value="" onChange={() => {}} />
          </Field>
          <Field label="Note">
            <TextInput value="" onChange={() => {}} />
          </Field>
        </Dialog>
      </>
    );
  }

  it('starts in the body, keeps Tab and Shift+Tab inside, and is labelled and described', async () => {
    const user = userEvent.setup();
    render(<Demo />);
    await user.click(screen.getByRole('button', { name: 'Post accruals' }));
    const dialog = screen.getByRole('dialog', { name: 'Post accruals' });
    expect(dialog).toHaveAccessibleDescription('Interest and fees up to the posting date.');
    expect(screen.getByRole('textbox', { name: 'Posting date' })).toHaveFocus();

    // Forwards: date, note, Cancel, Post, then round to the close button and on to the date.
    await user.tab();
    expect(screen.getByRole('textbox', { name: 'Note' })).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'Post' })).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Outside' })).not.toHaveFocus();
    // Backwards from the first control wraps to the last.
    await user.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: 'Post' })).toHaveFocus();
    for (let i = 0; i < 12; i += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });

  it('returns focus to the control that opened it, however it is closed', async () => {
    const user = userEvent.setup();
    render(<Demo />);
    const opener = screen.getByRole('button', { name: 'Post accruals' });
    await user.click(opener);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();

    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(opener).toHaveFocus();
  });
});
