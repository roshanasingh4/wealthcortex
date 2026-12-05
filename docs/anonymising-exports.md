# Anonymising exports before you share them

This guide is for the person who exports client data from the system in use today and wants to share it, for
example to compare figures between two systems, without revealing whose portfolio it is. No programming is needed.

The tool is a small command that runs on your own computer. It never connects to the internet and sends nothing
anywhere. It reads your exported files, and writes anonymised copies into a separate folder. Your original files are
never changed.

> **WARNING: review every output file before you share it.**
>
> The tool replaces what it can recognise. It cannot understand your data the way you do. Open every output file and
> go through the checklist in [Review before sharing](#review-before-sharing). You are responsible for what you send.

## What it does

- Replaces client names, PAN and other tax ids, Aadhaar-like numbers, account, folio, DP id, client id and bank
  account numbers, IFSC codes, addresses, phone numbers and e-mail addresses with made-up stand-ins ("pseudonyms").
- Uses the same stand-in every time for the same original. "Asha Verma" becomes, say, `Client-7F3K2Q` in the holdings
  file, in the transactions file and in next month's files too, so the anonymised files still fit together.
- Looks inside remarks and narration text for client names and numbers it has already seen in a column of their
  own, and for anything shaped like a PAN, an e-mail address, a mobile number or a 12-digit Aadhaar-like number.
- Keeps securities (names, ISINs, symbols), prices, rates, percentages and dates exactly as they are.
- Optionally multiplies every quantity and money amount by one secret number, so the size of the portfolio is hidden
  while the arithmetic still works.
- Keeps the layout: title rows, blank rows, repeated header rows, total rows, columns and sheets stay where they were.

## What it does not do

- It does not guarantee that nobody can be identified. See [Limitations](#limitations).
- It does not change security names, ISINs, prices or dates. An unusual holding or an exact date can point to a person.
- It does not change dates of birth, gender, occupation or state. It tells you when it sees such a column.
- It does not read PDF, Word or old `.xls` files. Only `.csv` and `.xlsx`. Save an `.xls` file as `.xlsx` first.
- It does not understand text. A name written differently in a remark ("A. Verma", "Verma Asha", "ASHAVERMA") is
  not found.

## Step by step

### 1. Install Node.js (once)

Download the "LTS" version from the official Node.js website and install it with the default settings.

### 2. Get the WealthCortex folder ready (once)

Open a terminal (on Windows: "Command Prompt" or "PowerShell"; on a Mac: "Terminal"), go to the WealthCortex folder
and install its parts:

```
cd path/to/wealthcortex
npm install
```

### 3. Put your exports in a folder of their own

For example `C:\exports\march` or `/Users/you/exports/march`. Put only the `.csv` and `.xlsx` files you want to
anonymise in it.

### 4. Try it first without writing anything

```
npm run anonymise -w server -- "/Users/you/exports/march" "/Users/you/exports/march-anonymised" --dry-run
```

The first path is the folder with your exports (it can also be a single file). The second is the folder where the
anonymised copies will go. It must be a different folder, and not inside the first one. Keep the double quotes if a
path contains spaces. With `--dry-run` nothing is written: you only see the summary.

### 5. Read the summary

For every file, and every sheet of a workbook, the summary lists:

- **Replaced**: the columns treated as identifying, what each was taken for (names, PAN, account number ...), how
  many cells were replaced and how many distinct values there were. Check that every identifying column is here.
- **Scaled by the secret factor** (or "Quantities and amounts"): the columns taken for quantities and money amounts.
- **Identifiers found inside other columns and replaced**: for example a PAN or a known client name inside a
  narration.
- **Left untouched**: every other column. Read this list carefully. If a column here identifies a client, name it
  with one of the options below and run again.
- **Please check**: things the tool noticed but left alone, such as a date of birth, or a column of numbers that
  was not scaled.

If the tool says it found no row of column headings, tell it which row holds them, for example `--header-row 4`.

### 6. Run it for real

```
npm run anonymise -w server -- "/Users/you/exports/march" "/Users/you/exports/march-anonymised"
```

The output files are named `file-1.csv`, `file-2.xlsx` and so on, because file names often contain a client name.
The summary shows which is which. Add `--keep-file-names` to keep the original names; a name that contains a
recognised client name or number is still replaced.

### 7. Review before sharing

Go through [the checklist](#review-before-sharing), then share only the files in the output folder.

## What is replaced and what is kept

| In your file | In the output |
| --- | --- |
| Client, investor, holder, nominee, guardian, joint holder, family, RM names | `Client-7F3K2Q` |
| PAN | `ZZAPB1234C`: shaped like a PAN, always starting `ZZ`; the fourth letter (holder type) is kept |
| Aadhaar-like 12-digit number | `0000` followed by 8 digits |
| Account, bank account, demat account number | `ACC-K2M7Q9RT` |
| Folio number | `FOL-...` |
| DP id | `DP-...` |
| Client id, client code, UCC | `CID-...` |
| Other identifiers (tax id, passport, columns you name with `--id-columns`) | `ID-...` |
| IFSC, MICR, SWIFT | `ZZZZ0` followed by 6 characters |
| Address lines, city, pin code, branch | `Address-4HT2MN` |
| Phone or mobile number | `91-00000-12345` |
| E-mail address | `person-ab12cd34@example.invalid` |
| Security names, ISINs, symbols, scheme names, bank and broker names | unchanged |
| Prices, NAV, rates, percentages, average cost per unit | unchanged |
| Dates (including dates of birth) | unchanged |
| State, country, type, status, category | unchanged |
| Quantities and money amounts | unchanged, or scaled with `--scale-amounts` |
| Remarks, narration, any other column | unchanged, except identifiers found inside |

Empty cells and placeholders such as `-`, `NA` and `Nil` stay as they are. A cell that starts with `=`, `+`, `-` or
`@` and is not a number gets a leading apostrophe, so that a spreadsheet program does not run it as a formula.

In Excel workbooks every sheet is kept. Formulas are replaced by their last calculated value. Comments, author and
company details, links, headers and footers and pictures are not copied. A sheet name that contains a recognised
client name is changed.

### Telling the tool about your columns

The tool decides from the column heading. When it gets one wrong, or a heading is unusual, name the column yourself.
Write the headings exactly as they appear in the file, separated by commas:

```
npm run anonymise -w server -- "in" "out" --name-columns "Member,Second holder" --id-columns "Ref" --keep-columns "Portfolio"
```

| Option | Meaning |
| --- | --- |
| `--name-columns "A,B"` | these columns hold client names |
| `--id-columns "A,B"` | these columns hold identifying numbers or codes |
| `--amount-columns "A,B"` | these columns hold money amounts (scaled with `--scale-amounts`) |
| `--quantity-columns "A,B"` | these columns hold quantities (scaled with `--scale-amounts`) |
| `--keep-columns "A,B"` | never change these columns at all |
| `--header-row 4` | the column headings are on row 4 |
| `--config options.json` | read the same options from a file |

A config file looks like this:

```json
{
  "nameColumns": ["Member", "Second holder"],
  "idColumns": ["Ref"],
  "amountColumns": ["Lien"],
  "quantityColumns": [],
  "keepColumns": ["Portfolio"],
  "scaleAmounts": true
}
```

## Hiding the size of the portfolio: `--scale-amounts`

```
npm run anonymise -w server -- "in" "out" --scale-amounts
```

With this option every **quantity** and every **money amount** (values, costs, gains, charges, taxes, balances,
totals) is multiplied by the same secret number, somewhere between 0.5 and 1.5. **Prices, NAV per unit, rates,
percentages and dates are not changed.** Because quantity and value move together and the price stays, quantity
multiplied by price still equals value, totals still add up, and returns and percentages are the same as before.

Things to know:

- The secret number comes from your key. It is the same on every run with that key and is never shown.
- Quantities come out with at least four decimals (100 shares may become 73.1300), otherwise rounding would break
  the arithmetic. Amounts keep the number of decimals they had.
- Brackets for negatives, minus signs, thousands separators (Indian 12,34,567.50 or Western 1,234,567.50), currency
  marks and Dr/Cr marks stay as they were.
- A number column the tool did not recognise is not scaled. The summary lists it under "Please check". Add it with
  `--amount-columns` or `--quantity-columns` and run again, otherwise the file will not be consistent.
- Per-unit figures that are not prices (for example dividend per share) are left alone, which is correct.
- Scaling hides size. It does not hide which securities are held, or when.

## The key

The stand-ins are worked out from each original value and a secret key. The key is a random number made on your
computer the first time you run the tool, and stored in:

- Mac / Linux: `~/.wealthcortex/anonymise.key`
- Windows: `C:\Users\<you>\.wealthcortex\anonymise.key`

Use `--key-file <path>` to keep it somewhere else.

- **Keep the key private.** Anyone who has the key and a guess at a client's name or PAN can check whether that
  client is in your files. Never send the key with the anonymised files. The tool refuses to run if the key file
  would be inside the output folder, never writes the key into any output, and never prints it.
- **The same key gives the same stand-ins.** Keep the key if you will share more files later and they must match
  the earlier ones.
- **If you delete the key, or use `--new-key`, the link is gone for good.** New runs give different stand-ins, and
  nobody, including you, can work out which stand-in was which client, unless you kept a mapping file.

### Keeping your own list: `--mapping-file`

```
npm run anonymise -w server -- "in" "out" --mapping-file "/Users/you/private/mapping.csv"
```

This writes a list of every original value and its stand-in, so that you can translate a question about
`Client-7F3K2Q` back to the real client. **This file is as sensitive as the original data. Never share it.** The
tool refuses to write it into the output folder.

`--report <file>` saves the summary to a file. The report holds no original values and no input file names.

## Review before sharing

Open every output file and check:

- [ ] The "Left untouched" columns in the summary: does any of them identify a client?
- [ ] Remarks, narration, description and other free-text columns: names written differently, nicknames, employer
      names, cheque details, addresses.
- [ ] File names and sheet names.
- [ ] Title rows above the table ("Statement for ...") and anything below the table.
- [ ] Nominee, guardian, joint holder and family member names.
- [ ] Dates of birth, age, gender, occupation, city and state. Together they can single a person out.
- [ ] Rare securities: unlisted shares, a private company, a fund with few investors, an unusual bond.
- [ ] Unusually large holdings or transactions that someone in the market would recognise.
- [ ] Exact dates and amounts of well-known events (a large block deal, a promoter sale).
- [ ] Names of relationship managers, branches and staff.
- [ ] Hidden sheets in workbooks. They are kept and anonymised like the others.
- [ ] That you are sending only the output folder, and not the key, the mapping file or the originals.

If anything is left, either name the column with an option and run again, or remove it by hand in the output file.

## Limitations

Stated plainly, so that you can judge the risk:

- **Replacing names is not a guarantee of anonymity.** Someone who knows a client's portfolio, or who has another
  source to compare with, may recognise it from the securities held, the dates of transactions, or exact amounts.
  Scaling makes matching by amount harder; it does not remove the risk, because ratios, dates and securities stay.
- **The scale factor is one number for all files.** Someone who knows one true amount can work out the factor and
  undo the scaling everywhere.
- **Columns are recognised by their headings.** A column with a misleading or missing heading is treated as free
  text: only identifiers recognisable by their shape are replaced in it. The summary tells you how each column was
  treated; read it.
- **Names in free text are found only as they appear in a name column**, ignoring case, spacing, titles such as
  Mr and Dr, and punctuation. Reordered names, initials, or names run together are missed. A client whose name is
  also an ordinary word may cause that word to be replaced in remarks. Security name columns are never searched,
  so that a client called like a company does not damage them.
- **Numbers are matched as written.** `000123` and `123` (leading zeros lost by a spreadsheet) get different
  stand-ins.
- **Shape checks can be wrong both ways.** Any 10-digit number starting with 6 to 9 in a text column is treated as
  a mobile number and any 12-digit number as Aadhaar-like, even if it is a reference number. Account numbers inside
  remarks are found only if the same number also appears in an account column.
- **Two different originals can, very rarely, receive the same stand-in.** The tool tells you when this happens for
  names, PANs or account numbers. Phone stand-ins have only five varying digits and may repeat.
- **Workbook formatting is not fully kept.** Values, sheet order, column widths, merged cells and number formats
  are carried over; colours, fonts, formulas, charts and pictures are not.
- **CSV files** are written again with standard quoting. The separator, line endings and encoding are kept.
- **Only the first level of a folder is read.** Files in sub-folders are ignored, and files that are not `.csv` or
  `.xlsx` are neither anonymised nor copied.

## When something goes wrong

The tool explains problems in plain words and stops before writing anything when a file cannot be read or a folder
choice is unsafe. Add `--debug` to see technical detail to pass on to whoever supports you. `--help` lists every
option.
