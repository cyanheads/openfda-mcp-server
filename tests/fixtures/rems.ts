/**
 * @fileoverview Rows of FDA's three REMS files as they stood on 2026-12-28 (342
 * programs, 1,531 versions, 1,045 products): eleven programs, in file order, with
 * some of their versions and products.
 * @module tests/fixtures/rems
 */

import { csv, type FileAnswer } from '../helpers/fda-files.js';

const url = (event: string) =>
  `https://www.accessdata.fda.gov/scripts/cder/rems/index.cfm?event=${event}.page`;

export const REMS_URLS = {
  programs: url('csvAllRems'),
  versions: url('csvModification'),
  products: url('csvRemsProduct'),
};

const PROGRAM_HEADER = 'REMSID,Drug Name,REMS Shared System ,Website,Inactive_Flag';
const VERSION_HEADER =
  '"REMSID","REMS_Name","VersionID","Version_Date","Released_Flag","Moved_to_Shared_System_Flag","Medication_Guide_Flag","Communication_Plan_Flag","Elements_to_Assure_Safe_Use_Flag","Implementation_System_Flag","Prescriber_Certification_Flag","Dispenser_Certification_Flag","Patient_Enrollment_Flag","Prescriber_Training_Flag","Revision_Flag","Current_Approved_Flag","REMS_Goals"';
const PRODUCT_HEADER =
  'REMSID,REMS_Name,REMS_Product_ID,Established_Name,Trade_Name,Dosage_Form,Application_Type,Application_Number,Added_Date,Approval_Date,Withdrawal_Date,Label_Link,Drugs at FDA Link';

const PROGRAM_ROWS = [
  '"282","Abstral","No","","Active"',
  '"2","Adasuve","No","https://www.adasuverems.com/","Active"',
  '"397","Alvimopan Shared System REMS","Yes","https://www.alvimopanrems.com","Active"',
  '"351","Clozapine","Yes","https://www.newclozapinerems.com/home","Active"',
  '"15","Entereg","No","http://www.enteregrems.com/","Active"',
  '"410","Lenalidomide","Yes","https://www.LenalidomideREMS.com","Active"',
  '"17","Opioid Analgesic REMS","Yes","https://opioidanalgesicrems.com","Active"',
  '"43","Prolia","No","https://www.proliahcp.com/risk-evaluation-mitigation-strategy","Active"',
  '"46","Revlimid","No","https://www.celgeneriskmanagement.com/REMSPortal/rems/portal/REMSPortal.portal","Active"',
  '"64","Versacloz","No","http://www.versaclozregistry.com/","Active"',
  '"357","Zinbryta","No","http://www.zinbrytarems.com","Inactive"',
];

/** Goals keep FDA's markup and the line breaks inside their quotes. */
const VERSION_ROWS = [
  '"2","Adasuve","21","12/21/2012","0","0","0","1","1","1","0","1","0","0","0","0",""',
  '"15","Entereg","47","05/20/2008","0","0","0","1","1","1","0","1","0","0","0","0",""',
  '"43","Prolia","99","06/01/2010","0","0","1","1","0","0","0","0","0","0","0","0",""',
  '"64","Versacloz","144","02/06/2013","0","0","0","0","1","1","1","1","1","1","0","0",""',
  '"17","Opioid Analgesic REMS","169","07/09/2012","0","0","1","0","1","0","0","0","0","1","0","0",""',
  '"282","Abstral","624","01/07/2011","0","0","1","0","1","1","1","1","1","1","0","0",""',
  '"282","Abstral","625","12/28/2011","0","1","0","0","0","0","0","0","0","0","0","0",""',
  '"351","Clozapine","840","09/15/2015","0","0","0","0","1","1","1","1","0","1","0","0","<p>The goal of the Clozapine REMS Program is to mitigate the risk of severe neutropenia associated with the use of clozapine by:<p><ol>\r\n<li>Educating prescribers and pharmacists about the risk of severe neutropenia and appropriate monitoring requirements.</li>\r\n<li>Informing patients about the risk of severe neutropenia and appropriate monitoring requirements.</li>\r\n<li>Ensuring compliance with the monitoring schedule for absolute neutrophil count (ANC) prior to dispensing clozapine. </li>\r\n<li>Ensuring the prescriber documents a risk-benefit assessment when ANC falls below the acceptable range as described in the Prescribing Information. </li>\r\n<li>Establishing long-term safety and safe use of clozapine by enrolling all patients who receive clozapine in the registry. </li></ol>"',
  '"64","Versacloz","841","09/14/2015","0","1","0","0","0","0","0","0","0","0","0","0",""',
  '"357","Zinbryta","1039","11/01/2017","0","0","0","1","1","1","1","1","1","1","0","0","<p>To mitigate the risks of severe and fatal hepatic injury and serious immune mediated disorders associated with ZINBRYTA by:<p><ol>\r\n<li>Ensuring that prescribers are educated on the following:</li><ol>\r\n<li type=\'disc\'>the potential risks of severe and fatal hepatic injury and serious immune mediated disorders associated with the use of ZINBRYTA</li>\r\n<li type=\'disc\'>the need to counsel patients about these risks and the need for appropriate baseline and monthly monitoring</li></ol> \r\n<li>Ensuring that prescribers are educated on and adhere to:</li><ol>\r\n<li type=\'disc\'>required baseline and monthly monitoring and evaluation of patients who receive ZINBRYTA</li></ol> \r\n<li>Ensuring that patients are informed about:</li><ol>\r\n<li type=\'disc\'>the potential risks of severe and fatal hepatic injury and serious immune mediated disorders associated with the use of ZINBRYTA</li>\r\n<li type=\'disc\'>appropriate baseline and monthly monitoring</li></ol> \r\n<li>Enrollment of all patients in a registry to further support long-term safety and safe use of ZINBRYTA</li></ol>"',
  '"15","Entereg","1198","12/19/2019","0","1","0","0","0","0","0","0","0","0","0","0",""',
  '"397","Alvimopan Shared System REMS","1199","12/19/2019","0","0","0","0","1","1","0","1","0","0","0","0","<p>The goal of the Alvimopan REMS Program is to mitigate the potential risk of myocardial infarction by:<p><ol>\r\n<li>Ensuring that alvimopan is used only for short-term use (no more than 15 doses) in a hospital inpatient setting.</li></ol>"',
  '"351","Clozapine","1204","06/13/2025","1","0","0","0","0","0","0","0","0","0","0","0",""',
  '"46","Revlimid","1239","09/24/2020","0","0","0","0","1","1","1","0","1","0","0","0","<p>The goals of the REVLIMID risk evaluation and mitigation strategy are as follows:<p><ol>\r\n<li>To prevent the risk of embryo-fetal exposure to REVLIMID.</li>\r\n<li>To inform prescribers, patients, and pharmacists on the serious risks and safe-use conditions for REVLIMID.</li></ol>"',
  '"46","Revlimid","1284","05/21/2021","0","1","0","0","0","0","0","0","0","0","0","0",""',
  '"410","Lenalidomide","1285","05/21/2021","0","0","0","0","1","1","1","1","1","0","0","0","<p>The goals of the Lenalidomide risk evaluation and mitigation strategy are as follows:<p><ol>"',
  '"357","Zinbryta","1340","05/01/2018","0","0","0","0","0","0","0","0","0","0","0","1",""',
  '"351","Clozapine","1417","09/29/2023","0","0","0","0","1","1","1","1","1","1","1","0","<p>The goal of the Clozapine REMS Program is to mitigate the risk of severe neutropenia associated with the use of clozapine by:<p><ol><li>Educating prescribers and pharmacists about the risk of severe neutropenia and appropriate monitoring requirements.</li>\r\n<li>Informing patients about the risk of severe neutropenia and appropriate monitoring requirements.</li>\r\n<li>Ensuring prescribers submit documentation that periodic monitoring of patients is performed to identify severe neutropenia </li>\r\n<li>Ensuring the prescriber documents a risk-benefit assessment when ANC falls below the acceptable range as described in the Prescribing Information. </li>\r\n<li>Establishing long-term safety and safe use of clozapine by enrolling all patients who receive clozapine in the registry. </li></ol>"',
  '"15","Entereg","1512","","0","0","0","0","0","0","0","0","0","0","0","0",""',
  '"43","Prolia","1574","06/09/2025","0","0","0","1","0","0","0","0","0","0","1","1","<p>The goal of the Prolia REMS is to mitigate the risk of severe hypocalcemia in patients with advanced\r\nchronic kidney disease (CKD), including dialysis-dependent patients, associated with Prolia.<p>\r\nObjective 1: Inform healthcare providers on:\r\n<li type=“disc”>Risk of severe hypocalcemia with advanced chronic kidney disease (estimated glomerular\r\nfiltration rate [eGFR] < 30 ml/min/1.73 m2)\r\n<li type=“disc”>Need to assess for presence of chronic kidney disease-mineral bone disorder (CKD-MBD)\r\nbefore initiating Prolia in patients with advanced chronic kidney disease</li></ol>"',
  '"397","Alvimopan Shared System REMS","1610","09/23/2025","0","0","0","0","1","1","0","1","0","0","0","1","The goal of the Alvimopan REMS is to mitigate the potential risk of myocardial infarction by: <ol>\r\n1. Ensuring that alvimopan is used only for short-term use (no more than 15 doses) in a hospital\r\ninpatient setting"',
  '"410","Lenalidomide","1658","04/27/2026","0","0","0","0","1","1","1","1","1","1","0","1","The goals of the Lenalidomide REMS are as follows: <ol>\r\n<li> To prevent the risk of embryo-fetal exposure to lenalidomide.\r\n<li> To inform prescribers, patients, and pharmacists on the serious risks and safe-use conditions for lenalidomide. </ol>"',
  '"2","Adasuve","1665","05/11/2026","0","0","0","0","1","1","0","1","0","0","1","1","The goal of ADASUVE REMS is to mitigate the risk of negative outcomes (respiratory distress or respiratory arrest) associated \r\nwith Adasuve induced bronchospasm by:<p><ol>\r\n<ol><li>Ensuring that Adasuve is dispensed only in certified healthcare settings that have:\r\n<ol type=\'a\'><li>Immediate access on site to supplies and healthcare professionals competent\r\n in the management of acute bronchospasm and access to emergency assistance for symptoms that require immediate attention. Healthcare settings must have a short-acting bronchodilator \r\n(e.g. albuterol), for the immediate treatment of bronchospasm; this shortacting bronchodialter can be delivered by inhaler (with spacer) or nebulizer.</li>\r\n<li>Processes and procedures to ensure that patients are screened for conditions for which\r\nAdasuve is contraindicated and monitored for signs of bronchospasms.</li></ol>"',
  '"17","Opioid Analgesic REMS","1671","06/18/2026","0","0","1","0","1","0","0","0","0","1","0","1","The goal of the Opioid Analgesic REMS is to mitigate the risks of addiction, abuse, and misuse, which can lead to overdose and death. The Opioid Analgesic REMS is one of many national, state, and local efforts to address the misuse and abuse of prescription opioid analgesics (OA). <br><br>\r\nThe REMS will be assessed through these objectives: <ol>\r\n<li type=\'disc\'>Objective 1: Healthcare providers involved in the treatment and monitoring of patients in pain (including pharmacists and nurses) are educated on recommended pain management practices, including counseling patients and appropriate OA prescribing\r\n<li type=\'disc\'>Objective 2: Patients are educated on the risks of OAs and the need for proper storage and disposal of OAs\r\n<li type=\'disc\'>Objective 3: Patients are offered a safe disposal system as an option to safely dispose of unused Oas"',
];

const PRODUCT_ROWS = [
  '"2","Adasuve","5","loxapine","Adasuve","aerosol, powder","NDA","`022549","12/21/2012","12/21/2012","","b074f950-246a-41f0-aedf-32f38998a4b1","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=022549"',
  '"15","Entereg","29","alvimopan","Entereg","capsule","NDA","`021775","05/20/2008","05/20/2008","09/16/2024","77a67dc6-35d3-48ff-9d18-292d4d442f70","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=021775"',
  '"17","Opioid Analgesic REMS","31","morphine sulfate","Avinza","capsule, extended release","NDA","`021260","07/09/2012","03/20/2002","11/12/2015","","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=021260"',
  '"43","Prolia","121","denosumab","Prolia","injection","BLA","`125320","06/01/2010","06/01/2010","","49e5afe9-a0c7-40c4-af9f-f287a80c5c88","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=125320"',
  '"46","Revlimid","124","lenalidomide","Revlimid","capsule","NDA","`021880","08/03/2010","12/27/2005","","5fa97bf5-28a2-48f1-8955-f56012d296be","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=021880"',
  '"64","Versacloz","157","clozapine","Versacloz","suspension","NDA","`203479","02/06/2013","02/06/2013","","693cb9d4-39db-4ecf-9eae-b01f06f8d5d1","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=203479"',
  '"351","Clozapine","447","clozapine","Clozaril","tablet","NDA","`019758","09/15/2015","09/26/1989","","5f0c6f5f-b906-4c8f-8580-3939a476a1c1","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=019758"',
  '"351","Clozapine","449","clozapine","","tablet","ANDA","`075713","09/15/2015","11/15/2002","","53bdb79c-c4cf-4818-b1f0-225e67a14536","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=075713"',
  '"351","Clozapine","456","clozapine","Versacloz","suspension","NDA","`203479","09/15/2015","02/06/2013","","693cb9d4-39db-4ecf-9eae-b01f06f8d5d1","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=203479"',
  '"357","Zinbryta","479","daclizumab","Zinbryta","injection","BLA","`761029","05/27/2016","05/27/2016","05/01/2018","6ced5f68-cb45-44d2-b88a-f5edd2761137","http://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&varApplNo=761029"',
  '"17","Opioid Analgesic REMS","825","meperidine hydrochloride","Demerol","tablet","NDA","`5010","09/18/2018","","","",""',
  '"397","Alvimopan Shared System REMS","944","alvimopan","Entereg","capsule","NDA","`21775","12/19/2019","05/20/2008","09/16/2024","",""',
  '"397","Alvimopan Shared System REMS","945","alvimopan","","capsule","ANDA","`208295","12/19/2019","12/19/2019","","",""',
  '"17","Opioid Analgesic REMS","1018","Morphine Sulfate","","tablet","ANDA","`207270","06/02/2021","06/02/2021","06/25/2021","",""',
  '"410","Lenalidomide","1020","Lenalidomide","","capsule","ANDA","`201452","05/21/2021","05/21/2021","","",""',
  '"410","Lenalidomide","1022","Lenalidomide","Revlimid","capsule","NDA","`021880","05/21/2021","12/27/2005","","",""',
  '"17","Opioid Analgesic REMS","1045","morphine sulfate","","tablet","ANDA","`207270","01/12/2022","01/12/2022","11/03/2023","",""',
];

/** Each file opens with a blank line and ends its lines with a line feed. */
const file = (header: string, rows: readonly string[]) => `\n${[header, ...rows].join('\n')}\n`;

/** A version file of these rows alone. */
export const versionFile = (rows: readonly string[]) => file(VERSION_HEADER, rows);

/**
 * The site serving the three files: the rows above with `added` ones after them, or for
 * a file named in `answers`, that answer in its place.
 */
export function remsSite(
  added: { programs?: string[]; versions?: string[]; products?: string[] } = {},
  answers: Partial<Record<keyof typeof REMS_URLS, FileAnswer>> = {},
): Record<string, FileAnswer> {
  const { programs = [], versions = [], products = [] } = added;
  return {
    [REMS_URLS.programs]:
      answers.programs ?? csv(file(PROGRAM_HEADER, [...PROGRAM_ROWS, ...programs])),
    [REMS_URLS.versions]: answers.versions ?? csv(versionFile([...VERSION_ROWS, ...versions])),
    [REMS_URLS.products]:
      answers.products ?? csv(file(PRODUCT_HEADER, [...PRODUCT_ROWS, ...products])),
  };
}

const row = (header: string, cells: Readonly<Record<string, string>>, blank: string) =>
  header
    .split(',')
    .map((name) => name.replaceAll('"', '').trim())
    .map((name) => `"${cells[name] ?? (name.endsWith('_Flag') ? blank : '')}"`)
    .join(',');

/** A row of the program file, active unless told otherwise. */
export const programRow = (cells: Record<string, string>) =>
  row(PROGRAM_HEADER, { Inactive_Flag: 'Active', 'REMS Shared System': 'No', ...cells }, '');

/** A row of the version file, every flag 0 unless told otherwise. */
export const versionRow = (cells: Record<string, string>) => row(VERSION_HEADER, cells, '0');

/** A row of the product file. */
export const productRow = (cells: Record<string, string>) => row(PRODUCT_HEADER, cells, '');
