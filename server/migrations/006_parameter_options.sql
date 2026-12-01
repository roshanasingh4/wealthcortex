-- Choices for parameters that are picked from a list.
update parameter set options = '[{"value":"fifo","label":"First in, first out"},{"value":"lifo","label":"Last in, first out"},{"value":"average","label":"Average cost"},{"value":"highest_cost","label":"Highest cost first"}]'
  where key = 'default_lot_method';
update parameter set options = '[{"value":"simple","label":"Simple return"},{"value":"dietz","label":"Dietz"},{"value":"modified_dietz","label":"Modified Dietz"},{"value":"twr_daily","label":"Time-weighted, daily valuation"},{"value":"xirr","label":"Money-weighted (XIRR)"},{"value":"nav","label":"Unit value (NAV)"}]'
  where key = 'default_return_method';
