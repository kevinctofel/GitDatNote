import { useRepository } from "../../src/web/repo-context";
import { RepositorySelector } from "../../src/web/components/RepositorySelector";

/**
 * Test stand-in for the shell's repository area (RepositoryArea): renders
 * the same real `RepositorySelector` control wired to the shared
 * repository context, so tests that mount a view without the full
 * AppShell can still drive selection through an accessible `<select>` —
 * exactly as the sidebar/drawer does in the app.
 */
export function ContextRepositorySelector() {
  const { repositories, selected, selectRepository } = useRepository();
  return (
    <RepositorySelector
      repositories={repositories}
      selected={selected}
      onSelect={selectRepository}
    />
  );
}
