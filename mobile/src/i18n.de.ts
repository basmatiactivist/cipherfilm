// German texts, keyed by the English wording in the code (i18n.ts). One file per part of the app, so they can grow
// independently; a key that appears in two files must say the same.
import { deBackup } from "./i18n/de.backup";
import { deSearch } from "./i18n/de.search";
import { deApp } from "./i18n/de.app";
import { deReport } from "./i18n/de.report";
import { deSecurity } from "./i18n/de.security";
import { deCleanup } from "./i18n/de.cleanup";
import { deEdit } from "./i18n/de.edit";
import { deAdmin } from "./i18n/de.admin";
import { deMemories } from "./i18n/de.memories";
import { deFolders } from "./i18n/de.folders";
import { deFeedback } from "./i18n/de.feedback";
import { deSharing } from "./i18n/de.sharing";
import { deSafety } from "./i18n/de.safety";
import { dePair } from "./i18n/de.pair";
import { deCreate } from "./i18n/de.create";
import { deComments } from "./i18n/de.comments";
import { dePartner } from "./i18n/de.partner";
import { deSso } from "./i18n/de.sso";
import { deSimplify } from "./i18n/de.simplify";
import { deKinds } from "./i18n/de.kinds";

export const de: Record<string, string> = { ...deApp, ...deSearch, ...deBackup, ...deReport, ...deSecurity, ...deCleanup, ...deEdit, ...deAdmin, ...deMemories, ...deFolders, ...deFeedback, ...deSharing, ...deSafety, ...dePair, ...deCreate, ...deComments, ...dePartner, ...deSso, ...deSimplify, ...deKinds };
