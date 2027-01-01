interface Who {
  clientId: string | null;
  customerEmail: string;
  customerName: string;
}

export interface TopCustomer {
  name: string;
  totalInvoiced: number;
  invoiceCount: number;
  outstanding: number;
}

const plain = (email: string) => email.trim().toLowerCase();

/**
 * Who was invoiced the most. Two customers can have one name, and one customer
 * several, so it goes by the client an invoice is linked to, or else by where it
 * was sent. An unlinked one sent to the address of a single client is theirs.
 */
export function topCustomers(
  invoiced: (Who & { invoiced: number; count: number; latest: Date | null })[],
  owing: (Who & { owed: number })[],
  most: number,
): TopCustomer[] {
  const clientsAt = new Map<string, Set<string>>();
  for (const { clientId, customerEmail } of [...invoiced, ...owing]) {
    if (!clientId) continue;
    const at = plain(customerEmail);
    clientsAt.set(at, (clientsAt.get(at) ?? new Set()).add(clientId));
  }
  const keyOf = ({ clientId, customerEmail }: Who) => {
    const at = plain(customerEmail);
    const clients = [...(clientsAt.get(at) ?? [])];
    const client = clientId ?? (clients.length === 1 ? clients[0] : null);
    return client ? `client:${client}` : `email:${at}`;
  };

  const customers = new Map<string, TopCustomer & { named: number }>();
  for (const row of invoiced) {
    const key = keyOf(row);
    const customer = customers.get(key) ?? {
      name: row.customerName,
      totalInvoiced: 0,
      invoiceCount: 0,
      outstanding: 0,
      named: -1,
    };
    // Called what their newest invoice calls them.
    const named = row.latest?.getTime() ?? 0;
    if (named > customer.named) {
      customer.name = row.customerName;
      customer.named = named;
    }
    customer.totalInvoiced += row.invoiced;
    customer.invoiceCount += row.count;
    customers.set(key, customer);
  }
  for (const row of owing) {
    const customer = customers.get(keyOf(row));
    if (customer) customer.outstanding += row.owed;
  }
  return [...customers.values()]
    .sort((a, b) => b.totalInvoiced - a.totalInvoiced || a.name.localeCompare(b.name))
    .slice(0, most)
    .map(({ named: _named, ...customer }) => customer);
}
