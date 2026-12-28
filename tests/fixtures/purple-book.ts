/**
 * @fileoverview Rows of FDA's Purple Book files as they stood on 2026-12-28: a cut
 * of November 2026 (2,261 rows), and of the July and August 2026 files, which write
 * numbers, dates, and a missing reference product in other ways.
 * @module tests/fixtures/purple-book
 */

import { csv, notPosted } from '../helpers/fda-files.js';

/** The address of a month's file, e.g. `('november', 2026)`. */
export const purpleBookUrl = (month: string, year: number) =>
  `https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/${year}/purplebook-search-${month}-data-download.csv`;

export const PURPLE_BOOK_HEADER =
  'N/R/U,Applicant,BLA Number,Proprietary Name,Proper Name,License Type,Strength,Dosage Form,Route of Administration,Product Presentation,Marketing Status,Licensure,Approval Date,Inter. Approval Date,Ref. Product Proper Name,Ref. Product Proprietary Name,Supplement Number,Submission Type,Inter. Supplement Number,License Number,Product Number,Center,Date of First Licensure,Exclusivity Expiration Date,First Interchangeable Exclusivity Exp. Date,Ref. Product Exclusivity Exp. Date,Orphan Exclusivity Exp. Date,Patent List Provided';

const wide = (text: string) => `${text}${','.repeat(27)}`;

/** The two lists of a file, its lines ending as FDA's do. `changes` are the rows between the headers. */
export const purpleBookCsv = (
  rows: readonly string[],
  {
    title = 'November 2026',
    changes = NOVEMBER_CHANGES,
  }: { title?: string; changes?: readonly string[] } = {},
) =>
  `${[
    wide(`Purple Book Monthly Historical Data Changes Report - ${title}`),
    wide(''),
    wide(
      'Newly Approved Products (N)  / Products Added in Current Release (R) / Updated Products (U)',
    ),
    PURPLE_BOOK_HEADER,
    ...changes,
    wide(''),
    PURPLE_BOOK_HEADER,
    ...rows,
  ].join('\r\n')}\r\n`;

const PEBRILZO =
  'N,Biocon Biologics Inc.,761501,Pebrilzo,pertuzumab-qcay,351(k) Biosimilar,420MG/14ML (30MG/ML),Injection ,Intravenous,Single-Dose Vial,Rx,Licensed,"November 12, 2026",,,,,Original,,2324,001,CDER,,,,,,';

/** Two of the thirteen rows FDA lists as this month's changes. The full list repeats them. */
const NOVEMBER_CHANGES = [
  'N,"Inovio Pharmaceuticals, Inc.",125825,voceryq,doruxapapogene ralaplasmid and lalikinogene sifuplasmid-gxfd,351(a),6.25MG/ML,Injection,Intramuscular,Single-Dose Cartridge,Rx,Licensed,"October 30, 2026",,,,0,Original,,2358,001,CBER,,,,,"October 30, 2033",',
  PEBRILZO,
];

/** Rows of the full list, in this order: trailing spaces, blank cells, and texts in date columns are FDA's. */
const NOVEMBER_ROWS = [
  ',AbbVie Inc.,125057,Humira,adalimumab,351(a),40MG/0.8ML,Injection ,Subcutaneous,Autoinjector,Rx,Licensed,"December 31, 2002",,,,,Original,,1889,001,CDER,,,,,"February 24, 2028",YES',
  ',AbbVie Inc.,125057,Humira,adalimumab,351(a),20MG/0.4ML,Injection ,Subcutaneous,Pre-Filled Syringe,Disc*,Licensed,"February 21, 2008",,,,114,Supplement,,1889,003,CDER,,,,,"February 24, 2028",YES',
  ',"Boehringer Ingelheim Pharmaceuticals, Inc.",761058,Cyltezo,adalimumab-adbm,351(k) Interchangeable,40MG/0.4ML,Injection ,Subcutaneous,Pre-Filled Syringe,Rx,Licensed,"April 30, 2024","May 20, 2025",adalimumab,Humira,26,Supplement,31,2006,005,CDER,,,,,,',
  ',"Fresenius Kabi USA, LLC",761255,Idacio,adalimumab-aacf,351(k) Biosimilar,40MG/0.8ML,Injection ,Subcutaneous,Autoinjector,Rx,Licensed,"December 13, 2022",,adalimumab,Humira,,Original,,2146,001,CDER,,,,,,',
  ',Biocon Biologics Inc.,761406,Yesintek,ustekinumab-kfce,351(k) Interchangeable,45MG/0.5ML,Injection ,Subcutaneous,Single-Dose Vial,Rx,Licensed,"November 29, 2024","April 30, 2025",ustekinumab,Stelara,,Original,,2324,001,CDER,,,,,,',
  ',Biocon Biologics Inc.,761406,Yesintek,ustekinumab-kfce,351(k) Biosimilar,45MG/0.5ML,Injection ,Subcutaneous,Autoinjector,Rx,Licensed,"August 14, 2026",,ustekinumab,Stelara,2,Supplement,,2324,005,CDER,,,,,,',
  PEBRILZO,
  ',Merck Sharp & Dohme LLC,125508,Gardasil 9,"Human Papillomavirus 9-valent Vaccine, Recombinant",351(a),0.5ML,Injection,Intramuscular,Pre-Filled Syringe,Rx,Licensed,"December 10, 2014",, ,,0,Original,,0002,001,CBER,,,,,,',
  ',"Takeda Pharmaceuticals U.S.A., Inc.",761133,Entyvio,vedolizumab,351(a),108MG/0.68ML,Injection ,Subcutaneous,Pre-Filled Syringe,Rx,Licensed,"September 27, 2023",,,,,Original,,1898,001,CDER,Not Eligible,,,,,',
  ',"CELLTRION, Inc.",761088,Truxima,rituximab-abbs,351(k) Interchangeable,100MG/10ML (10MG/ML),Injection ,Intravenous,Single-Dose Vial,Rx,Licensed,"November 28, 2018","June 29, 2026",rituximab,Rituxan,,Original,35,1996,001,CDER,,,Date TBD,,,',
  ',AbbVie Inc.,020032,Survanta,beractant,351(a), 200MG/8ML (25MG/ML),Suspension,Intratracheal,Single-Dose Vial,Rx,Licensed,"July 1, 1991",,,,,Original,,1889,002,CDER,,,,,"July 2, 1998",',
  ',Baxter Healthcare Corporation,208157,Myxredlin,insulin human ,351(a),100UNITS/100ML (1UNIT/ML),Injection ,Intravenous,Single-Dose Container,Rx,Licensed,"June 20, 2019",,,,,Original,,140,001,CDER,,,,,,',
  ',Dr. Reddy\'s Laboratories SA,761376,Zimrixby,rituximab-cdxx,351(k) Biosimilar,100MG/10ML (10MG/ML),Injection ,Intravenous,Single-Dose Vial,Rx,Licensed,"July 31, 2026",,rituximab,Rituxan,,Original,,2320,001,CDER,,,,,,',
  ',Jubilant HollisterStier LLC,103870,N/A,"Insects (Whole Body), Mite Dermatophagoides farinae",351(a),"10,000AU/ML",Injection,Subcutaneous,Multi-Dose Vial,Rx,Licensed,"March 13, 1924",, ,,0,Original,,1272,001,CBER,,,,,,',
  ',"ALK-Abello, Inc.",103061,N/A,"Animal Allergens, Standardized Cat Pelt",351(a),"10,000BAU/ML",Injection,Percutaneous,Dropper Vial,Rx,Voluntarily Revoked,"September 29, 1950",, ,,0,Original,,1256,001,CBER,,,,,,',
  ',Amgen Inc.,103951,Aranesp,darbepoetin alpha,351(a),10MCG/0.4ML,Injection ,"Intravenous, Subcutaneous ",Pre-Filled Syringe,Rx,Licensed,,,,,,Supplement,,1080,049,CDER,,,,,,',
  ',Merck Sharp & Dohme LLC,101062,,Antivenin (Latrodectus mactans),351(a),NLT6000U,For Injection,Intravenous,Single-Dose Vial,Rx,Licensed,"February 13, 1936",, ,,0,Original,,0002,001,CBER,,,,,,',
  ',"Allergy Laboratories, Inc.",101379,N/A,"Pollens - Grasses, Bermuda Grass Cynodon dactylon",351(a),"10,000BAU/ML",Injection,Percutaneous,Dropper Vial,Disc,Voluntarily Revoked,"June 14, 1930",, ,,0,Original,,0103,001,CBER,,,,,,',
  ',"Allergy Laboratories, Inc.",101380,N/A,"Pollens - Grasses, Bluegrass, Kentucky (June) Poa pratensis",351(a),"100,000BAU/ML",Injection,Percutaneous,Dropper Vial,Disc,Voluntarily Revoked,"June 14, 1930",, ,,0,Original,,0103,003,CBER,,,,,,',
];

export const PURPLE_BOOK_CSV = purpleBookCsv(NOVEMBER_ROWS);

/** The site on a day in December 2026: that month is not posted, and November's file is. */
export const PURPLE_BOOK_SITE = {
  [purpleBookUrl('december', 2026)]: notPosted,
  [purpleBookUrl('november', 2026)]: csv(PURPLE_BOOK_CSV),
};

/**
 * Rows of the July file (two-digit years, BLA numbers without their leading zeros,
 * `N/A` for no reference product), then two of August's, where `13-Mar-24` is 1924.
 */
export const SHORT_DATE_ROWS = [
  ',AbbVie Inc.,20032,Survanta,beractant,351(a),200MG/8ML (25MG/ML),Suspension,Intratracheal,Single-Dose Vial,Rx,Licensed,1-Jul-91,,N/A,N/A,,Original,,1889,002,CDER,,,,,2-Jul-98,',
  ',AbbVie Inc.,125057,Humira,adalimumab,351(a),40MG/0.8ML,Injection,Subcutaneous,Autoinjector,Rx,Licensed,31-Dec-02,,N/A,N/A,,Original,,1889,001,CDER,,,,,24-Feb-28,YES',
  ',"Boehringer Ingelheim Pharmaceuticals, Inc.",761058,Cyltezo,adalimumab-adbm,351(k) Interchangeable,40MG/0.4ML,Injection,Subcutaneous,Pre-Filled Syringe,Rx,Licensed,30-Apr-24,20-May-25,adalimumab,Humira,26,Supplement,31,2006,005,CDER,,,,,,',
  ',Jubilant HollisterStier LLC,103870,N/A,"Insects (Whole Body), Mite Dermatophagoides farinae",351(a),"10,000AU/ML",Injection,Subcutaneous,Multi-Dose Vial,Rx,Licensed,13-Mar-24,, ,,0,Original,,1272,001,CBER,,,,,,',
  ',"Genentech, Inc.",103909,TNKase,tenecteplase,351(a),25MG,For Injection,Intravenous,Single-Dose Vial,Rx,Licensed,28-Feb-25,,,,5197,Supplement,,1048,002,CDER,,,,,,',
];
