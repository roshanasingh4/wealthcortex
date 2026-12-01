import { EmptyState, LinkButton, PageHeader } from '../ui';

export function NotFound() {
  return (
    <>
      <PageHeader title="Page not found" />
      <EmptyState
        title="There is no page at this address"
        description="The link may be out of date, or the page may have moved. Use the navigation on the left, or press / to filter it."
        action={<LinkButton to="/">Go to home</LinkButton>}
      />
    </>
  );
}
