// Loads every system template. Other modules add their own with registerTemplate
// (the reconciliation module registers its statement templates this way).
import './prices.js';
import './transactions.js';
import './masters.js';
import './corporateActions.js';

export { registerTemplate, getTemplate, allTemplates, col, req } from './registry.js';
