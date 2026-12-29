import { LEAVE_TYPE_LABELS, type DeadlineStatus, type LeaveType } from "./types";

export interface ParsedLeaveData {
  userName?: string;
  startDate?: string;
  endDate?: string;
  type?: LeaveType;
  days?: number;
  reason?: string;
  projectName?: string;
  progress?: number;
  deadlineStatus?: DeadlineStatus;
  handoverNotes?: string;
  emergencyContact?: string;
  checkResearchNote?: boolean;
  checkGanttChart?: boolean;
  checkStakeholder?: boolean;
}

const PREFIX = "Stitch-Leave-v1:";
const textFields = ["userName","startDate","endDate","reason","projectName","handoverNotes","emergencyContact"] as const;
const checks = ["checkResearchNote","checkGanttChart","checkStakeholder"] as const;

// Never serialize the entire request (IDs, approvals, signatures and ledger entries).
function formFields(raw: ParsedLeaveData): ParsedLeaveData {
  const result: ParsedLeaveData = {};
  for (const field of textFields) if (typeof raw[field] === "string") result[field] = raw[field];
  for (const field of checks) if (typeof raw[field] === "boolean") result[field] = raw[field];
  if (typeof raw.type === "string" && Object.hasOwn(LEAVE_TYPE_LABELS, raw.type)) result.type = raw.type;
  if (typeof raw.progress === "number" && raw.progress >= 0 && raw.progress <= 100) result.progress = raw.progress;
  if (raw.deadlineStatus && ["completed","on_track","delayed"].includes(raw.deadlineStatus)) result.deadlineStatus = raw.deadlineStatus;
  return result;
}

export function leaveSubject(data: ParsedLeaveData) {
  return PREFIX + encodeURIComponent(JSON.stringify(formFields(data)));
}

function validDay(value: string | undefined) {
  return !!value && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0,10) === value;
}

export function readSubject(subject: string): ParsedLeaveData | null {
  if (!subject.startsWith(PREFIX)) return null;
  const data = formFields(JSON.parse(decodeURIComponent(subject.slice(PREFIX.length))));
  if (!validDay(data.startDate) || !validDay(data.endDate) || data.endDate! < data.startDate! || !data.type)
    throw Error("Invalid leave form");
  return data;
}

export async function readLeavePDF(file: File): Promise<ParsedLeaveData | null> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = "/api/pdf-worker";
  const task = pdfjs.getDocument({ data: await file.arrayBuffer() });
  try {
    const pdf = await task.promise;
    const {info} = await pdf.getMetadata();
    const subject = (info as {Subject?:string}).Subject;
    const embedded = typeof subject === "string" && readSubject(subject);
    if (embedded) return embedded;
    const pages: string[] = [];
    for (let i=1; i<=pdf.numPages; i++) {
      const content = await (await pdf.getPage(i)).getTextContent();
      pages.push(content.items.map(item => "str" in item ? item.str : "").join(" "));
    }
    const result = await parseLeavePDF(pages.join("\n"));
    if (!validDay(result.startDate) || (result.endDate && (!validDay(result.endDate) || result.endDate < result.startDate!))) return null;
    return result;
  } finally {
    await task.destroy();
  }
}

export async function parseLeavePDF(text: string): Promise<ParsedLeaveData> {
  const result: ParsedLeaveData = {};

  // 신청인
  const nameMatch = text.match(/신청인[:\s]+([가-힣]{2,5})/);
  if (nameMatch) result.userName = nameMatch[1];

  // 날짜 (YYYY-MM-DD 또는 YYYY.MM.DD)
  const dates = [...text.matchAll(/(\d{4}[-./]\d{2}[-./]\d{2})/g)].map((m) =>
    m[1].replace(/[./]/g, "-")
  );
  if (dates.length >= 1) result.startDate = dates[0];
  if (dates.length >= 2) result.endDate = dates[1];

  // 휴가 종류
  if (/오후.*반차|\bPM\b/i.test(text)) result.type = "half-pm";
  else if (/반차|\bAM\b/i.test(text)) result.type = "half-am";
  else if (/월차/i.test(text)) result.type = "monthly";
  else if (/연차/i.test(text)) result.type = "annual";

  // 일수
  const daysMatch = text.match(/(\d+(?:\.\d+)?)\s*일/);
  if (daysMatch) result.days = parseFloat(daysMatch[1]);

  // 사유
  const reasonMatch = text.match(/사유[:\s]+([\s\S]+?)(?:\n|프로젝트|담당자)/);
  if (reasonMatch) result.reason = reasonMatch[1].trim().slice(0, 100);

  // 프로젝트명
  const projectMatch = text.match(/프로젝트[명:\s]+([\s\S]+?)(?:\n|진행)/);
  if (projectMatch) result.projectName = projectMatch[1].trim().slice(0, 50);

  // 진행률
  const progressMatch = text.match(/진행률?[:\s]+(\d+)/);
  if (progressMatch) result.progress = parseInt(progressMatch[1]);

  // 비상연락망
  const phoneMatch = text.match(/(\d{3}[-\s]?\d{3,4}[-\s]?\d{4})/);
  if (phoneMatch) result.emergencyContact = phoneMatch[1].replace(/\s/g, "-");

  return result;
}
