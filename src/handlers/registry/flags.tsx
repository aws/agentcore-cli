import z from "zod";
import { flag } from "../../router";

export const registryId = flag("registry-id", "registry ID or ARN", z.string().trim().min(1));
export const recordId = flag("record-id", "record ID or ARN", z.string().trim().min(1));
export const nameFlag = flag("name", "name", z.string().trim().min(1));
export const descriptionFlag = flag("description", "description", z.string().optional());
export const pagination = [
  flag("max-results", "maximum records per page", z.number().int().positive().optional()),
  flag("next-token", "nextToken from the previous page", z.string().min(1).optional()),
] as const;
