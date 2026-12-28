/**
 * @fileoverview Rows of FDA's list of AI-enabled devices as its CSV file had them
 * on 2026-12-28 (posted 2026-12-09, 1,709 rows), in file order.
 * @module tests/fixtures/ai-enabled-devices
 */

export const AI_DEVICE_URL = 'https://www.fda.gov/media/178541/download';

const HEADER =
  'Date of Final Decision,Submission Number,Device,Company,Panel (Lead),Primary Product Code';

/** Each row keeps what is odd in it: mis-encoded punctuation, a tab and a line break in a cell, a misspelled panel. */
const ROWS = [
  '09/30/2026,K254302,ECG Analysis Software (AiTiALVSD),"Medical AI Co., Ltd.",Cardiovascular,QYE',
  '09/30/2026,K262257,Spine Planning (3.0); Spine & Trauma Navigation; Alignment System Spine,Brainlab SE,Neurology,OLO',
  '09/25/2026,K260055,syngo.CT Brain Quantification,"Siemens Medical Solutions USA, Inc.",Radiology,QIH',
  '09/17/2026,K261729,EnSite\u0099 X EP System,Abbott Medical,Cardiovascular,DQK',
  '05/22/2026,DEN250057,PCWP Analysis Software,"Cardiosense, Inc.",Cardiovascular,SIF',
  '03/27/2026,K253270,Contour ProtégéAI+,"Mim Software, Inc.",Radiology,QKB',
  '11/21/2025,P130020/S005,Senographe Pristina 3D,GE Healthcare,Radiology,OTE',
  '06/10/2025,K250354,"Viz Subdural+, Viz SUBDURAL PLUS","Viz.ai, Inc.",Radiology,QIH',
  '06/21/2024,K233253,eCARTv5 Clinical Deterioration Suite (\u0093eCART\u0094),"AgileMD, Inc.",Cardiovascular,QNL',
  '12/12/2023,DEN230027,NaviCam ProScan,"\t\nAnkon Technologies co., ltd",Gastroenterology-Urology,QZF',
  '04/19/2023,K223552,"Brainlab Elements \u0096 Trajectory Planning (2.6), Elements Stereotaxy, Elements Lead Localization, Elements Trajectory Planning Cranial",Brainlab AG,Neurology,HAW',
  '02/01/2023,K230020,BriefCase,"Aidoc Medical, Ltd.",Radiology,QFM',
  '12/05/2022,K222692,BriefCase,"Aidoc Medical, Ltd.",Radiology,QFM',
  '03/15/2018,K173839,Tissue of Origin Test Kit-FFPE,"Cancer Genetics, Inc.",Clinical Toxcicology,OIW',
  '02/13/2018,DEN170073,ContaCT,"Viz.Al, Inc.",Radiology,QAS',
  '09/29/1995,P950009,AUTOPAP(R) 300 QC AUTOMATIC PAP SCREENER/QC SYSTEM,BD DIAGNOSTICS,Pathology,NMN',
];

/** The file with these data rows under FDA's header, its lines ending as FDA's do. */
export const aiDeviceCsv = (rows: readonly string[]) => `${[HEADER, ...rows].join('\r\n')}\r\n`;

export const AI_DEVICE_CSV = aiDeviceCsv(ROWS);
