// The feeds this module reads natively. Add a connector here and it appears on the Feeds screen.
import { amfiNav, amfiSchemes } from './connectors/amfi.js';
import { nseCorporateActions } from './connectors/corporateActions.js';
import { bseCash, nseCash, nseDerivatives } from './connectors/exchange.js';
import { bseListed, nseListed } from './connectors/listing.js';
import { camsTransactions, kfintechTransactions } from './connectors/registrar.js';

const CONNECTORS = [nseCash, bseCash, amfiNav, nseDerivatives, nseListed, bseListed, amfiSchemes, nseCorporateActions, camsTransactions, kfintechTransactions];
const byCode = new Map(CONNECTORS.map((c) => [c.code, c]));

export const allConnectors = () => CONNECTORS;
export const getConnector = (code) => byCode.get(code) || null;

/** Feeds whose unknown rows stop a commit until each is matched or set aside: they move clients' holdings. */
export const isStrict = (connector) => connector.kind === 'transaction';

/** What the API shows of a connector. */
export const publicConnector = (c) => ({
  code: c.code, name: c.name, group: c.group, kind: c.kind, template: c.template, accept: c.accept, description: c.description, file_hint: c.fileHint,
  options: c.options || [], strict: isStrict(c),
  layouts: c.layouts.map((l) => ({ id: l.id, label: l.label, version: l.version, verified: l.verified })),
});
