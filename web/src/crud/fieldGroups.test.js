import { describe, expect, it } from 'vitest';
import { groupFields, groupOf } from './fieldGroups.js';

const f = (name, type = 'text', extra = {}) => ({ name, type, label: name, ...extra });
const shape = (sections) => sections.map((section) => [section.title, section.fields.map((field) => field.name)]);

describe('groupFields', () => {
  it('keeps a short form in one Details section, with long text after it', () => {
    const sections = groupFields([f('code'), f('name'), f('active', 'boolean'), f('notes', 'textarea')], { label: 'Broker' });
    expect(shape(sections)).toEqual([
      ['Details', ['code', 'name', 'active']],
      ['Notes and extra data', ['notes']],
    ]);
  });

  it('splits a strategy-like master into identity, dates, figures and notes', () => {
    const fields = [f('code'), f('name'), f('kind', 'select'), f('fund_manager_id', 'ref'), f('benchmark_id', 'ref'), f('approach'), f('start_date', 'date'), f('close_date', 'date'), f('min_investment', 'decimal'), f('min_additional', 'decimal'), f('min_redemption', 'decimal'), f('notes', 'textarea'), f('active', 'boolean')];
    expect(shape(groupFields(fields, { label: 'Strategy' }))).toEqual([
      ['Identity', ['code', 'name', 'kind', 'fund_manager_id', 'benchmark_id', 'approach', 'active']],
      ['Dates', ['start_date', 'close_date']],
      ['Amounts and rates', ['min_investment', 'min_additional', 'min_redemption']],
      ['Notes and extra data', ['notes']],
    ]);
  });

  it('keeps contact and address fields together, including a long address', () => {
    const fields = [f('code'), f('name'), f('contact_name'), f('relationship_manager_id', 'ref'), f('advisor_id', 'ref'), f('branch_id', 'ref'), f('email'), f('phone'), f('address', 'textarea'), f('city'), f('state'), f('postal_code'), f('contact_preference', 'select'), f('share_reports_with_rm', 'boolean'), f('share_reports_with_advisor', 'boolean'), f('ext_refs', 'json')];
    expect(shape(groupFields(fields, { label: 'Family group' }))).toEqual([
      ['Identity', ['code', 'name', 'relationship_manager_id', 'advisor_id', 'branch_id']],
      ['Contact and address', ['contact_name', 'email', 'phone', 'address', 'city', 'state', 'postal_code', 'contact_preference']],
      ['Settings', ['share_reports_with_rm', 'share_reports_with_advisor']],
      ['Notes and extra data', ['ext_refs']],
    ]);
  });

  it('leaves a lone date or switch with the identity', () => {
    const fields = [f('family_group_id', 'ref'), f('code'), f('name'), f('kind', 'select'), f('tax_id'), f('date_of_birth', 'date'), f('email'), f('phone'), f('is_head_of_family', 'boolean'), f('ext_refs', 'json')];
    expect(shape(groupFields(fields, { label: 'Owner' }))).toEqual([
      ['Identity', ['family_group_id', 'code', 'name', 'kind', 'tax_id', 'date_of_birth', 'is_head_of_family']],
      ['Contact', ['email', 'phone']],
      ['Notes and extra data', ['ext_refs']],
    ]);
  });

  it('never makes more than four sections', () => {
    const fields = [f('code'), f('name'), f('kind'), f('email'), f('phone'), f('from', 'date'), f('to', 'date'), f('rate', 'decimal'), f('cap', 'decimal'), f('a', 'boolean'), f('b', 'boolean'), f('notes', 'textarea')];
    const sections = groupFields(fields, { label: 'Thing' });
    expect(sections.length).toBeLessThanOrEqual(4);
    expect(sections.flatMap((section) => section.fields)).toHaveLength(fields.length);
    expect(sections[sections.length - 1].title).toBe('Notes and extra data');
  });

  it('uses the server sections when fields carry one', () => {
    const fields = [f('code'), f('name', 'text', { section: 'identity' }), f('rate', 'decimal', { section: 'Charging rules' }), f('basis', 'select', { section: 'Charging rules' }), f('notes', 'textarea', { section: 'identity' })];
    expect(shape(groupFields(fields, { label: 'Fee template', description: 'Rules used to bill.' }))).toEqual([
      ['Details', ['code']],
      ['Identity', ['name', 'notes']],
      ['Charging rules', ['rate', 'basis']],
    ]);
  });

  it('files fields by what they are', () => {
    expect(groupOf(f('mailing_address', 'textarea'))).toBe('contact');
    expect(groupOf(f('sort_order', 'integer'))).toBe('identity');
    expect(groupOf(f('payload', 'json'))).toBe('notes');
    expect(groupOf(f('estate', 'text'))).toBe('identity');
  });
});
