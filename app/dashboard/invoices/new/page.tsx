"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { useSession } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  Plus,
  Trash2,
  User,
  FileText,
} from "lucide-react";
import toast from "react-hot-toast";
import {
  calculateInvoiceTotals,
  dollarsToCents,
  lineAmountsCents,
  toLocalDateInputValue,
  addDaysLocalDateInputValue,
} from "@/lib/invoices/calc";
import { lineItemsError } from "@/lib/invoices/line-items-error";
import { USUAL_FOOTER } from "@/lib/invoices/usual-footer";
import {
  ANOTHER_CUSTOMER,
  customerChange,
  type FormCustomer,
} from "@/lib/invoices/former-customer";
import { SameCustomerQuestion } from "@/components/invoices/SameCustomerQuestion";
import { postInvoiceOnce } from "@/lib/invoices/post-invoice-once";
import { LineExIncPrices } from "@/components/invoices/LineExIncPrices";
import { DEFAULT_GST_TREATMENT } from "@/lib/gst-rules";
import { useOrganizationGst } from "@/hooks/use-organization-gst";
import { DashboardListPageHeader } from "@/app/dashboard/components/DashboardListPageHeader";
import { SimpleDashboardPageFrame } from "@/app/dashboard/components/SimpleDashboardPageFrame";
import { workspaceHubLinks } from "@/lib/dashboard/workspace-secondary-links";
import Link from "next/link";

interface Client {
  id: string;
  name: string;
  email: string;
  phone?: string;
  address?: string;
  company?: string;
}

interface LineItem {
  id: string;
  description: string;
  category?: string;
  quantity: number;
  unitPrice: number;
  gstRate: number;
}

export default function NewInvoicePage() {
  const router = useRouter();
  const rawSearchParams = useSearchParams();
  const searchParams = useMemo(
    () => rawSearchParams ?? new URLSearchParams(),
    [rawSearchParams],
  );
  const [loading, setLoading] = useState(false);
  const [_loadingClients, setLoadingClients] = useState(false);
  const {
    treatment: gstTreatment,
    ready: gstReady,
    failed: gstFailed,
  } = useOrganizationGst();
  // RA-7743: the hook starts at the AU default. Show no tax figure and keep
  // saving disabled until the tenant's own treatment is known.
  const gstKnown = gstReady && !gstFailed;

  // Customer selection
  const [customerType, setCustomerType] = useState<"client" | "manual">(
    "manual",
  );
  const [clients, setClients] = useState<Client[]>([]);
  const [selectedClientId, setSelectedClientId] = useState("");
  const { data: session } = useSession();
  // Whose details are in the form, so choosing a client fills them in once.
  const shownClientId = useRef("");
  const customerTouched = useRef(false);
  // Named by the link that opened the page, so the list is still to come.
  const chosenBeforeList = useRef(false);
  // Whoever the details were filled in for.
  const former = useRef<FormCustomer | null>(null);
  const [asking, setAsking] = useState(false);
  // The client's details, kept off the form until it is known to be for them.
  const toFill = useRef<Client | null>(null);

  // Manual customer details (optional prefill from Restoration Documents / Quote)
  const [customerName, setCustomerName] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerAddress, setCustomerAddress] = useState("");
  const [customerABN, setCustomerABN] = useState("");

  // Invoice details
  const [invoiceDate, setInvoiceDate] = useState(() =>
    toLocalDateInputValue(),
  );
  const [dueInDays, setDueInDays] = useState(30);
  const [dueDate, setDueDate] = useState(() =>
    addDaysLocalDateInputValue(new Date(), 30),
  );

  // Line items
  const [lineItems, setLineItems] = useState<LineItem[]>([
    {
      id: crypto.randomUUID(),
      description: "",
      category: "",
      quantity: 1,
      unitPrice: NaN,
      gstRate: DEFAULT_GST_TREATMENT.ratePercent,
    },
  ]);

  // Additional charges
  const [discountType, setDiscountType] = useState<"amount" | "percentage">(
    "amount",
  );
  const [discountAmount, setDiscountAmount] = useState("");
  const [discountPercentage, setDiscountPercentage] = useState("");
  const [shippingAmount, setShippingAmount] = useState("");

  // Notes
  const [notes, setNotes] = useState("");
  const [terms, setTerms] = useState(
    "Payment is due within 30 days from the date of this invoice. Late payments may incur additional charges.",
  );
  const [footer, setFooter] = useState(USUAL_FOOTER);

  useEffect(() => {
    const name = searchParams.get("customerName");
    const email = searchParams.get("customerEmail");
    const prefillNotes = searchParams.get("notes");
    const clientIdParam = searchParams.get("clientId");
    if (name) setCustomerName(name);
    if (email) setCustomerEmail(email);
    if (prefillNotes) setNotes(prefillNotes);
    if (clientIdParam) {
      chosenBeforeList.current = true;
      setCustomerType("client");
      setSelectedClientId(clientIdParam);
    }
  }, [searchParams]);

  useEffect(() => {
    const inspectionId = searchParams.get("inspectionId");
    if (!inspectionId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/inspections/${inspectionId}`);
        if (!res.ok) {
          if (!cancelled) {
            toast.error(
              "Could not load job details — you can still create the invoice manually.",
            );
          }
          return;
        }
        const data = await res.json();
        if (cancelled) return;
        const insp = data.inspection ?? data;
        // The job's client, unless someone has been chosen or typed meanwhile.
        if (insp.clientId && !customerTouched.current) {
          chosenBeforeList.current = true;
          setCustomerType("client");
          setSelectedClientId(insp.clientId);
        }
        if (insp.propertyAddress && !searchParams.get("customerName")) {
          setNotes((prev) =>
            prev.trim()
              ? prev
              : `Restoration work — ${insp.propertyAddress}${insp.inspectionNumber ? ` (${insp.inspectionNumber})` : ""}`,
          );
        }
      } catch {
        /* optional prefill */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [searchParams]);

  useEffect(() => {
    fetchClients();
  }, []);

  useEffect(() => {
    if (!gstReady) return;
    setLineItems((items) =>
      items.map((item) =>
        item.gstRate === DEFAULT_GST_TREATMENT.ratePercent
          ? { ...item, gstRate: gstTreatment.ratePercent }
          : item,
      ),
    );
  }, [gstReady, gstTreatment.ratePercent]);

  useEffect(() => {
    // Auto-calculate due date when invoice date or due in days changes.
    // Parse the YYYY-MM-DD input as a LOCAL calendar date (not UTC) so the
    // derived due date stays on the user's local calendar.
    const [y, m, d] = invoiceDate.split("-").map((n) => parseInt(n, 10));
    if (!y || !m || !d) return;
    const date = new Date(y, m - 1, d);
    setDueDate(addDaysLocalDateInputValue(date, parseInt(dueInDays.toString(), 10)));
  }, [invoiceDate, dueInDays]);

  // What is on the form, for the client list to read when it comes.
  const onForm = useRef({ name: "", email: "", phone: "", address: "", abn: "" });
  onForm.current = {
    name: customerName,
    email: customerEmail,
    phone: customerPhone,
    address: customerAddress,
    abn: customerABN,
  };

  useEffect(() => {
    // Auto-fill customer details once when a client is selected
    if (selectedClientId === shownClientId.current) return;
    const client = clients.find((c) => c.id === selectedClientId);
    if (!client) return;
    shownClientId.current = client.id;
    // The list can come after someone has started typing. What they typed stays,
    // and says whether it is still this client.
    former.current = { name: client.name, email: client.email };
    const now = onForm.current;
    const typed = (value: string, field?: string) =>
      value.trim() && value !== (field && searchParams.get(field)) ? value : "";
    const name = typed(now.name, "customerName");
    const email = typed(now.email, "customerEmail");
    const typing = name || email || typed(now.phone) || typed(now.address) || typed(now.abn);
    toFill.current = null;
    setAsking(false);
    if (chosenBeforeList.current && typing) {
      chosenBeforeList.current = false;
      const shown = { name: name || client.name, email: email || client.email };
      setCustomerName(shown.name);
      setCustomerEmail(shown.email);
      const change = customerChange(former.current, shown);
      if (change === "ask") {
        toFill.current = client;
        setAsking(true);
        return;
      }
      if (change === "another") {
        former.current = null;
        shownClientId.current = "";
        setCustomerType("manual");
        setSelectedClientId("");
        return;
      }
      if (!now.phone.trim()) setCustomerPhone(client.phone || "");
      if (!now.address.trim()) setCustomerAddress(client.address || "");
      return;
    }
    chosenBeforeList.current = false;
    setCustomerName(client.name);
    setCustomerEmail(client.email);
    setCustomerPhone(client.phone || "");
    setCustomerAddress(client.address || "");
    // A client has no saved ABN, and the last customer's is not theirs.
    setCustomerABN("");
  }, [selectedClientId, clients, searchParams]);

  const fetchClients = async () => {
    setLoadingClients(true);
    try {
      const response = await fetch("/api/clients?limit=100");
      if (response.ok) {
        const data = await response.json();
        setClients(data.clients || []);
      } else {
        const body = await response.json().catch(() => ({}));
        toast.error(
          typeof body.error === "string"
            ? body.error
            : "Failed to load clients",
        );
      }
    } catch (error) {
      console.error("Failed to fetch clients:", error);
      toast.error("Failed to load clients. Please try again.");
    } finally {
      setLoadingClients(false);
    }
  };

  /**
   * Takes the former customer off the form once it names another, and asks when
   * that isn't clear. True when the form has to be looked at before it is saved.
   */
  const noteAnotherCustomer = () => {
    const change = customerChange(former.current, { name: customerName, email: customerEmail });
    const details = [customerPhone, customerAddress, customerABN].some((value) => value.trim());
    const ask = change === "ask" && (details || toFill.current !== null);
    setAsking(ask);
    if (ask) return true;
    if (change !== "another") return false;
    takeCustomerOff();
    return true;
  };

  const takeCustomerOff = () => {
    toFill.current = null;
    former.current = null;
    shownClientId.current = "";
    setCustomerType("manual");
    setSelectedClientId("");
    setCustomerPhone("");
    setCustomerAddress("");
    setCustomerABN("");
    setAsking(false);
    toast(ANOTHER_CUSTOMER);
  };

  const addLineItem = () => {
    setLineItems([
      ...lineItems,
      {
        id: crypto.randomUUID(),
        description: "",
        category: "",
        quantity: 1,
        unitPrice: NaN,
        gstRate: gstTreatment.ratePercent,
      },
    ]);
  };

  const removeLineItem = (id: string) => {
    if (lineItems.length === 1) {
      toast.error("At least one line item is required");
      return;
    }
    setLineItems(lineItems.filter((item) => item.id !== id));
  };

  const updateLineItem = (id: string, field: keyof LineItem, value: any) => {
    setLineItems(
      lineItems.map((item) =>
        item.id === id ? { ...item, [field]: value } : item,
      ),
    );
  };

  const calculateFinancials = () => {
    // Mirror the server's persisted computation exactly (lib/invoices/calc),
    // so the total previewed here equals the total that gets saved. Convert
    // the form's dollar inputs to integer cents first, matching the payload
    // sent to the API on submit.
    const { subtotalExGST, gstAmount, totalIncGST } = calculateInvoiceTotals({
      lineItems: lineItems.map((item) => ({
        quantity: item.quantity,
        unitPrice: dollarsToCents(item.unitPrice || 0),
        gstRate: item.gstRate,
      })),
      discountAmount:
        discountType === "amount" && discountAmount
          ? dollarsToCents(parseFloat(discountAmount))
          : undefined,
      discountPercentage:
        discountType === "percentage" && discountPercentage
          ? parseFloat(discountPercentage)
          : undefined,
      shippingAmount: shippingAmount
        ? dollarsToCents(parseFloat(shippingAmount))
        : undefined,
      defaultGstRatePercent: gstTreatment.ratePercent,
    });

    return {
      subtotal: subtotalExGST,
      gst: gstAmount,
      total: totalIncGST,
    };
  };

  // Once it is made, this page is on its way out: pressing again makes no other.
  const made = useRef(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (made.current) return;
    if (!gstKnown) {
      toast.error(
        gstFailed
          ? "We couldn't load your GST settings, so tax can't be calculated. Reload the page to try again."
          : "Loading your organisation tax settings. Please try again.",
      );
      return;
    }

    // Validation
    if (!customerName.trim()) {
      toast.error("Customer name is required");
      return;
    }

    if (!customerEmail.trim()) {
      toast.error("Customer email is required");
      return;
    }

    if (noteAnotherCustomer()) return;

    const lineError = lineItemsError(lineItems);
    if (lineError) {
      toast.error(lineError);
      return;
    }

    try {
      setLoading(true);

      const payload: any = {
        customerName: customerName.trim(),
        customerEmail: customerEmail.trim(),
        customerPhone: customerPhone.trim() || null,
        customerAddress: customerAddress.trim() || null,
        customerABN: customerABN.trim() || null,
        invoiceDate,
        dueDate,
        lineItems: lineItems.map((item) => ({
          description: item.description.trim(),
          category: item.category?.trim() || null,
          quantity: item.quantity,
          unitPrice: dollarsToCents(item.unitPrice), // Convert to cents
          gstRate: item.gstRate,
        })),
        notes: notes.trim() || null,
        terms: terms.trim() || null,
        // Emptied, it stays empty: the PDF puts the usual words in for none.
        footer: footer.trim(),
      };

      // Add client relationship
      if (customerType === "client" && selectedClientId) {
        payload.clientId = selectedClientId;
      }

      // Add discounts
      if (discountType === "amount" && discountAmount) {
        payload.discountAmount = dollarsToCents(parseFloat(discountAmount));
      } else if (discountType === "percentage" && discountPercentage) {
        payload.discountPercentage = parseFloat(discountPercentage);
      }

      // Add shipping
      if (shippingAmount) {
        payload.shippingAmount = dollarsToCents(parseFloat(shippingAmount));
      }

      const posted = await postInvoiceOnce(session?.user?.id ?? "", payload);
      if (posted.kind !== "made") {
        toast.error(posted.message);
        return;
      }
      made.current = true;
      toast.success(
        posted.already
          ? "That invoice was already made. Here it is."
          : "Invoice created successfully",
      );
      router.push(`/dashboard/invoices/${posted.id}`);
    } catch (error) {
      console.error("Failed to create invoice:", error);
      toast.error("An error occurred while creating the invoice");
    } finally {
      setLoading(false);
    }
  };

  const financials = calculateFinancials();

  return (
    <SimpleDashboardPageFrame className="space-y-6 pb-12 pt-2">
      <DashboardListPageHeader
        eyebrow="Simple workspace"
        title="Get a Bill Out"
        description="Create an invoice for a client or one-off customer. Opened from a job? Client and notes prefill when available."
        icon={<FileText className="h-7 w-7 text-brand-harbour-500" aria-hidden />}
        secondaryLinks={workspaceHubLinks({
          omitHref: "/dashboard/invoices/new",
        })}
        primaryAction={
          <Link
            href="/dashboard/invoices"
            className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-neutral-200 px-4 text-sm font-medium text-neutral-800 hover:bg-neutral-100 dark:border-slate-600 dark:text-slate-100 dark:hover:bg-slate-800 sm:w-auto"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            All invoices
          </Link>
        }
      />

      <form method="post"
        onSubmit={handleSubmit}
      >
        {/* What is typed while it is being saved would not be in it. */}
        <fieldset
          disabled={loading}
          className="m-0 grid min-w-0 grid-cols-1 gap-6 border-0 p-0 lg:grid-cols-3"
        >
        {/* Main Form */}
        <div className="lg:col-span-2 space-y-6">
          {/* Customer Selection */}
          <div
            onChange={() => (customerTouched.current = true)}
            onClick={() => (customerTouched.current = true)}
            className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
              Customer Information
            </h2>

            {/* Customer Type Selection */}
            <div className="mb-4">
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-2">
                Customer Type
              </label>
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setCustomerType("client")}
                  className={`flex items-center gap-2 px-4 py-2 rounded-lg border-2 transition-colors ${
                    customerType === "client"
                      ? "border-brand-harbour-500 bg-brand-harbour-500/10 text-brand-harbour-600 dark:text-brand-harbour-400"
                      : "border-slate-300 dark:border-slate-600 hover:border-slate-400"
                  }`}
                >
                  <User className="h-4 w-4" />
                  <span>Existing Client</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    // Pressed again, it changes nothing: whoever the form was
                    // filled in for is still who it was filled in for.
                    if (customerType === "manual") return;
                    setCustomerType("manual");
                    setSelectedClientId("");
                    // With no client chosen, the form is for whoever it was for.
                    if (!shownClientId.current) return;
                    // It still shows the client, and this is someone else.
                    setCustomerName("");
                    setCustomerEmail("");
                    setCustomerPhone("");
                    setCustomerAddress("");
                    setCustomerABN("");
                    setAsking(false);
                    shownClientId.current = "";
                    former.current = null;
                  }}
                  className={`flex items-center gap-2 px-4 py-2 rounded-lg border-2 transition-colors ${
                    customerType === "manual"
                      ? "border-brand-harbour-500 bg-brand-harbour-500/10 text-brand-harbour-600 dark:text-brand-harbour-400"
                      : "border-slate-300 dark:border-slate-600 hover:border-slate-400"
                  }`}
                >
                  <FileText className="h-4 w-4" />
                  <span>Manual Entry</span>
                </button>
              </div>
            </div>

            {/* Client Selection */}
            {customerType === "client" && (
              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Select Client *
                  </label>
                  <select
                    value={selectedClientId}
                    onChange={(e) => {
                      chosenBeforeList.current = false;
                      setSelectedClientId(e.target.value);
                    }}
                    required
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                  >
                    <option value="">Choose a client...</option>
                    {clients.map((client) => (
                      <option key={client.id} value={client.id}>
                        {client.name}
                        {client.company && ` (${client.company})`}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {/* Manual Entry or Auto-filled Fields */}
            {(customerType === "manual" || selectedClientId) && (
              <div className="space-y-4 mt-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Customer Name *
                  </label>
                  <input
                    type="text"
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    onBlur={noteAnotherCustomer}
                    required
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Email *
                    </label>
                    <input
                      type="email"
                      value={customerEmail}
                      onChange={(e) => setCustomerEmail(e.target.value)}
                      onBlur={noteAnotherCustomer}
                      required
                      className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Phone
                    </label>
                    <input
                      type="tel"
                      value={customerPhone}
                      onChange={(e) => setCustomerPhone(e.target.value)}
                      className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Address
                  </label>
                  <textarea
                    value={customerAddress}
                    onChange={(e) => setCustomerAddress(e.target.value)}
                    rows={2}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                    ABN
                  </label>
                  <input
                    type="text"
                    value={customerABN}
                    onChange={(e) => setCustomerABN(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                  />
                </div>
                {asking && (
                  <SameCustomerQuestion
                    email={customerEmail.trim()}
                    onSame={() => {
                      former.current = { name: customerName, email: customerEmail };
                      const client = toFill.current;
                      toFill.current = null;
                      if (client && !customerPhone.trim()) setCustomerPhone(client.phone || "");
                      if (client && !customerAddress.trim()) setCustomerAddress(client.address || "");
                      setAsking(false);
                    }}
                    onAnother={takeCustomerOff}
                  />
                )}
              </div>
            )}
          </div>

          {/* Line Items */}
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                Line Items
              </h2>
              <button
                type="button"
                onClick={addLineItem}
                className="flex items-center gap-2 px-3 py-1.5 bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white rounded-lg transition-colors text-sm"
              >
                <Plus className="h-4 w-4" />
                <span>Add Item</span>
              </button>
            </div>

            <div className="space-y-3">
              {lineItems.map((item, _index) => (
                <div
                  key={item.id}
                  className="grid grid-cols-12 gap-3 items-start p-4 bg-slate-50 dark:bg-slate-700/30 rounded-lg"
                >
                  <div className="col-span-5">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Description *
                    </label>
                    <input
                      type="text"
                      value={item.description}
                      onChange={(e) =>
                        updateLineItem(item.id, "description", e.target.value)
                      }
                      required
                      className="w-full px-2 py-1.5 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>

                  <div className="col-span-2">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Quantity *
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      value={item.quantity}
                      onChange={(e) =>
                        updateLineItem(
                          item.id,
                          "quantity",
                          parseFloat(e.target.value) || 0,
                        )
                      }
                      required
                      min="0"
                      className="w-full px-2 py-1.5 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>

                  <div className="col-span-2">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Unit Price ($) *
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      value={Number.isNaN(item.unitPrice) ? "" : item.unitPrice}
                      onChange={(e) =>
                        updateLineItem(
                          item.id,
                          "unitPrice",
                          // Emptied is not free: it has to be typed.
                          parseFloat(e.target.value),
                        )
                      }
                      required
                      min="0"
                      className="w-full px-2 py-1.5 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>

                  <div className="col-span-2">
                    {/* RA-7896: the line ex GST and inc GST, per line, by the
                        same rule the server saves. */}
                    <div className="px-2 py-1.5 bg-slate-100 dark:bg-slate-600 border border-slate-300 dark:border-slate-600 rounded text-slate-900 dark:text-white">
                      <LineExIncPrices
                        amounts={lineAmountsCents(
                          item.quantity,
                          dollarsToCents(item.unitPrice || 0),
                          item.gstRate,
                        )}
                        incGstPending={
                          gstKnown
                            ? undefined
                            : gstFailed
                              ? "Unavailable"
                              : "Calculating..."
                        }
                      />
                    </div>
                  </div>

                  <div className="col-span-1 flex items-end justify-end">
                    <button
                      type="button"
                      onClick={() => removeLineItem(item.id)}
                      className="p-1.5 text-red-600 dark:text-red-400 hover:bg-red-500/10 rounded transition-colors"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Additional Charges */}
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
              Additional Charges & Discounts
            </h2>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Discount Type
                </label>
                <select
                  value={discountType}
                  onChange={(e) =>
                    setDiscountType(e.target.value as "amount" | "percentage")
                  }
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                >
                  <option value="amount">Fixed Amount ($)</option>
                  <option value="percentage">Percentage (%)</option>
                </select>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Discount Value
                </label>
                {discountType === "amount" ? (
                  <input
                    type="number"
                    step="0.01"
                    value={discountAmount}
                    onChange={(e) => setDiscountAmount(e.target.value)}
                    placeholder="0.00"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                  />
                ) : (
                  <input
                    type="number"
                    step="0.01"
                    value={discountPercentage}
                    onChange={(e) => setDiscountPercentage(e.target.value)}
                    placeholder="0"
                    max="100"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                  />
                )}
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Shipping/Delivery ($)
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={shippingAmount}
                  onChange={(e) => setShippingAmount(e.target.value)}
                  placeholder="0.00"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
            </div>
          </div>

          {/* Notes */}
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
              Notes & Terms
            </h2>

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Internal Notes
                </label>
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={3}
                  placeholder="Internal notes (not visible to customer)"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Payment Terms
                </label>
                <textarea
                  value={terms}
                  onChange={(e) => setTerms(e.target.value)}
                  rows={3}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Footer
                </label>
                <input
                  type="text"
                  value={footer}
                  onChange={(e) => setFooter(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Sidebar */}
        <div className="space-y-6">
          {/* Invoice Settings */}
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
              Invoice Settings
            </h2>

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Invoice Date *
                </label>
                <input
                  type="date"
                  value={invoiceDate}
                  onChange={(e) => setInvoiceDate(e.target.value)}
                  required
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Payment Due In (Days)
                </label>
                <input
                  type="number"
                  value={dueInDays}
                  onChange={(e) => setDueInDays(parseInt(e.target.value) || 0)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Due Date *
                </label>
                <input
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  required
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
            </div>
          </div>

          {/* Financial Summary */}
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
              Financial Summary
            </h2>

            <div className="space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-slate-600 dark:text-slate-400">
                  Subtotal (Ex GST)
                </span>
                <span className="font-medium text-slate-900 dark:text-white">
                  ${(financials.subtotal / 100).toFixed(2)}
                </span>
              </div>

              <div className="flex justify-between text-sm">
                <span className="text-slate-600 dark:text-slate-400">
                  GST
                </span>
                <span className="font-medium text-slate-900 dark:text-white">
                  {gstKnown
                    ? `$${(financials.gst / 100).toFixed(2)}`
                    : gstFailed
                      ? "Unavailable"
                      : "Calculating GST..."}
                </span>
              </div>

              <div className="flex justify-between text-lg font-bold pt-2 border-t border-slate-200 dark:border-slate-700">
                <span className="text-slate-900 dark:text-white">Total</span>
                <span className="text-slate-900 dark:text-white">
                  {gstKnown
                    ? `$${(financials.total / 100).toFixed(2)}`
                    : gstFailed
                      ? "Unavailable"
                      : "Calculating GST..."}
                </span>
              </div>
            </div>
          </div>

          {gstFailed && (
            <div
              role="alert"
              className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-800/60 dark:bg-red-950/30 dark:text-red-200"
            >
              We couldn&apos;t load your GST settings, so tax can&apos;t be
              calculated. Reload the page to try again.
            </div>
          )}

          {/* Action Buttons */}
          <div className="space-y-3">
            <button
              type="submit"
              disabled={loading || !gstKnown}
              className="w-full px-4 py-3 bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white rounded-lg transition-colors font-medium disabled:opacity-50"
            >
              {loading
                ? "Creating Invoice..."
                : gstKnown
                  ? "Create Invoice"
                  : gstFailed
                    ? "Tax settings unavailable"
                    : "Loading tax settings..."}
            </button>
            <button
              type="button"
              onClick={() => router.push("/dashboard/invoices")}
              disabled={loading}
              className="w-full px-4 py-2 border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
        </fieldset>
      </form>
    </SimpleDashboardPageFrame>
  );
}
