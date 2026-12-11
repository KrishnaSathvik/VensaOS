// Deleting a project row cascades to every project-owned table through foreign keys
// (ON DELETE CASCADE). Storage objects are removed separately under `<project_id>/`.

export function projectDeleteConfirmationMatches(
  projectName: string | null | undefined,
  confirmationName: string | null | undefined,
): boolean {
  return !!projectName && !!confirmationName && projectName.trim() === confirmationName.trim();
}
