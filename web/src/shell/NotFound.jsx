import { Compass } from 'lucide-react';
import { EmptyState, LinkButton, PageHeader } from '../ui';

export function NotFound() {
  return (
    <>
      <PageHeader title="Page not found" />
      <EmptyState
        icon={Compass}
        title="There is no page at this address"
        description="The link may be out of date, or the page may have moved. Use the navigation on the left, or press / to search."
        action={<LinkButton to="/">Go to home</LinkButton>}
      />
    </>
  );
}
