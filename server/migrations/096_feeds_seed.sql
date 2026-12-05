-- Feeds: starting data. Everything here can be edited on the screens afterwards.

-- Registrar transaction codes. The codes are the ones the registrars' transaction-wise reports carry; the
-- meanings were taken from secondary documentation (see the feeds README), so review them against your own
-- files. Codes not listed here stop a file at preview until somebody adds a row.
insert into feed_txn_type_map (registrar, code, description, match, action, txn_type_code) values
  ('cams', 'P',     'Purchase',                                   'exact',  'post',   'BUY'),
  ('cams', 'NFO',   'New fund offer subscription',                'exact',  'post',   'BUY'),
  ('cams', 'R',     'Redemption',                                 'exact',  'post',   'SELL'),
  ('cams', 'SI',    'Switch in (also the longer codes that start with SI)',  'prefix', 'post', 'SWITCH_IN'),
  ('cams', 'SO',    'Switch out (also the longer codes that start with SO)', 'prefix', 'post', 'SWITCH_OUT'),
  ('cams', 'TI',    'Transfer in',                                'exact',  'post',   'SEC_IN'),
  ('cams', 'TO',    'Transfer out',                               'exact',  'post',   'SEC_OUT'),
  ('cams', 'D',     'Dividend reinvested',                        'exact',  'post',   'DIV_REINVEST'),
  ('cams', 'DR',    'Dividend reinvested',                        'exact',  'post',   'DIV_REINVEST'),
  ('cams', 'DP',    'Dividend paid out',                          'exact',  'post',   'DIVIDEND'),
  ('cams', 'BON',   'Bonus units',                                'exact',  'review', null),
  ('cams', 'TICOB', 'Transfer in on change of broker (balance line, not a transaction)',  'exact', 'ignore', null),
  ('cams', 'TOCOB', 'Transfer out on change of broker (balance line, not a transaction)', 'exact', 'ignore', null),
  ('cams', 'N',     'Non-financial transaction',                  'exact',  'ignore', null),
  ('cams', 'J',     'Journal entry with no units or amount',      'exact',  'ignore', null),
  ('kfintech', 'P',   'Purchase',                                 'exact',  'post',   'BUY'),
  ('kfintech', 'NFO', 'New fund offer subscription',              'exact',  'post',   'BUY'),
  ('kfintech', 'R',   'Redemption',                               'exact',  'post',   'SELL'),
  ('kfintech', 'SI',  'Switch in',                                'exact',  'post',   'SWITCH_IN'),
  ('kfintech', 'SO',  'Switch out',                               'exact',  'post',   'SWITCH_OUT'),
  ('kfintech', 'TI',  'Transfer in',                              'exact',  'post',   'SEC_IN'),
  ('kfintech', 'TO',  'Transfer out',                             'exact',  'post',   'SEC_OUT'),
  ('kfintech', 'D',   'Dividend reinvested',                      'exact',  'post',   'DIV_REINVEST'),
  ('kfintech', 'DP',  'Dividend paid out',                        'exact',  'post',   'DIVIDEND')
on conflict do nothing;

-- Public download addresses as they were when this was written. All disabled.
insert into feed_source (feed_code, url_template) values
  ('nse_cm_bhavcopy', 'https://nsearchives.nseindia.com/content/cm/BhavCopy_NSE_CM_0_0_0_{YYYYMMDD}_F_0000.csv.zip'),
  ('bse_cm_bhavcopy', 'https://www.bseindia.com/download/BhavCopy/Equity/BhavCopy_BSE_CM_0_0_0_{YYYYMMDD}_F_0000.CSV'),
  ('nse_fo_bhavcopy', 'https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_{YYYYMMDD}_F_0000.csv.zip'),
  ('amfi_nav',        'https://portal.amfiindia.com/spages/NAVAll.txt')
on conflict do nothing;

insert into parameter (category, key, value, data_type, description) values
  ('Feeds', 'feeds_auto_download', 'false', 'boolean', 'Download the enabled public feeds (exchange bhavcopies, AMFI NAVs) once a day. Off: files are only ever uploaded by hand.'),
  ('Feeds', 'feeds_download_after', '19:30', 'text', 'Time of day (HH:MM, server time) after which the daily download is attempted'),
  ('Feeds', 'feeds_download_user_agent', 'WealthCortex-feeds/1.0', 'text', 'How the downloader identifies itself to the source'),
  ('Feeds', 'feeds_unmatched_keep_days', '30', 'integer', 'Days to keep the list of instruments a committed price file had that are not in the security master. The counts are kept for ever.')
on conflict (key) do nothing;
