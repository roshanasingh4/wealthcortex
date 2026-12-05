import { describe, expect, it } from 'vitest';
import { publicResource } from './crud.js';

describe('resource metadata sent to the web app', () => {
  it('passes a field\'s column priority through, and leaves it out when there is none', () => {
    const meta = publicResource({
      name: 'samples', table: 'sample', label: 'Sample',
      fields: [
        { name: 'code', label: 'Code', type: 'text', required: true },
        { name: 'region', label: 'Region', type: 'text', priority: 15 },
        { name: 'note', label: 'Note', type: 'text', priority: 'first', list: false },
      ],
    });
    const byName = Object.fromEntries(meta.fields.map((f) => [f.name, f]));
    expect(byName.region.priority).toBe(15);
    expect('priority' in byName.code).toBe(false);
    // Only a number counts; anything else is dropped rather than sent on.
    expect('priority' in byName.note).toBe(false);
    expect(byName.note.list).toBe(false);
  });
});
