"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, Plus, Trash2, User, FileText } from "lucide-react";
import toast from "react-hot-toast";
import Link from "next/link";
import {
  calculateInvoiceTotals,
  dollarsToCents,
  lineAmountsCents,
  toLocalDateInputValue,
  addDaysLocalDateInputValue,
} from "@/lib/invoices/calc";
import { LineExIncPrices } from "@/components/invoices/LineExIncPrices";
import {
  BillableSuggestionsPanel,
  type SuggestedLineView,
} from "@/components/invoices/BillableSuggestionsPanel";
import {
  DEFAULT_GST_TREATMENT,
  getGstTreatmentForCurrency,
} from "@/lib/gst-rules";
import { apiErrorMessage } from "@/lib/api-error-message";
import { ROUNDING_LINE_CATEGORY } from "@/lib/invoices/rounding-line";
import { lineItemsError } from "@/lib/invoices/line-items-error";
import { USUAL_FOOTER } from "@/lib/invoices/usual-footer";
import { writtenDay } from "@/lib/invoices/written-day";
import { ANSWER_FIRST, type CustomerFields } from "@/lib/invoices/former-customer";
import { useSameCustomer } from "@/hooks/use-same-customer";
import { SameCustomerQuestion } from "@/components/invoices/SameCustomerQuestion";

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

interface FetchedInvoice {
  updatedAt?: string;
  id: string;
  clientId?: string | null;
  invoiceNumber: string;
  status: string;
  currency: string;
  customerName: string;
  customerEmail: string;
  customerPhone?: string | null;
  customerAddress?: string | null;
  customerABN?: string | null;
  invoiceDate: string;
  dueDate: string;
  lineItems: Array<{
    id: string;
    description: string;
    category?: string | null;
    quantity: number;
    unitPrice: number;
    gstRate: number;
  }>;
  discountAmount?: number | null;
  discountPercentage?: number | null;
  shippingAmount?: number | null;
  notes?: string | null;
  terms?: string | null;
  footer?: string | null;
}

export default function EditInvoicePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const router = useRouter();
  const [invoiceId, setInvoiceId] = useState<string | null>(null);
  // The version on screen. A save replaces that version only.
  const [openedAt, setOpenedAt] = useState<string>();
  const [savedCustomer, setSavedCustomer] = useState({
    clientId: "",
    name: "",
    email: "",
    phone: "",
    address: "",
    abn: "",
  });
  // Whose details are in the form, so choosing a client fills them in once.
  const shownClientId = useRef("");
  const [loading, setLoading] = useState(false);
  const [fetching, setFetching] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [_loadingClients, setLoadingClients] = useState(false);
  const [defaultGstRate, setDefaultGstRate] = useState<number>(
    DEFAULT_GST_TREATMENT.ratePercent,
  );
  const [invoiceCountry, setInvoiceCountry] = useState<"AU" | "NZ">("AU");
  // Gap sweep item 1: which suggested labour/hire lines were added this session.
  const [addedSuggestionKeys, setAddedSuggestionKeys] = useState<Set<string>>(
    () => new Set(),
  );

  const [customerType, setCustomerType] = useState<"client" | "manual">(
    "manual",
  );
  const [clients, setClients] = useState<Client[]>([]);
  const [selectedClientId, setSelectedClientId] = useState("");

  const [customerName, setCustomerName] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerAddress, setCustomerAddress] = useState("");
  const [customerABN, setCustomerABN] = useState("");

  const onScreen: CustomerFields = {
    name: customerName,
    email: customerEmail,
    phone: customerPhone,
    address: customerAddress,
    abn: customerABN,
  };
  const fillIn = (customer: CustomerFields) => {
    setCustomerName(customer.name);
    setCustomerEmail(customer.email);
    setCustomerPhone(customer.phone);
    setCustomerAddress(customer.address);
    setCustomerABN(customer.abn);
  };
  const { belongsTo, check: checkCustomer, question } = useSameCustomer({
    now: onScreen,
    linked: customerType === "client" && selectedClientId !== "",
    takeOff: (left) => {
      shownClientId.current = "";
      setCustomerType("manual");
      setSelectedClientId("");
      fillIn(left);
    },
  });

  const [invoiceDate, setInvoiceDate] = useState(() =>
    toLocalDateInputValue(),
  );
  const [dueInDays, setDueInDays] = useState(30);
  const [dueDate, setDueDate] = useState(() =>
    addDaysLocalDateInputValue(new Date(), 30),
  );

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

  // Only a line the invoice already has is sent with its id.
  const savedLineIds = useRef(new Set<string>());

  const [discountType, setDiscountType] = useState<"amount" | "percentage">(
    "amount",
  );
  const [discountAmount, setDiscountAmount] = useState("");
  const [discountPercentage, setDiscountPercentage] = useState("");
  const [shippingAmount, setShippingAmount] = useState("");

  const [notes, setNotes] = useState("");
  const [terms, setTerms] = useState("");
  const [footer, setFooter] = useState("");

  useEffect(() => {
    const resolve = async () => {
      const { id } = await params;
      setInvoiceId(id);
    };
    resolve();
  }, [params]);

  useEffect(() => {
    if (!invoiceId) return;
    const fetchInvoice = async () => {
      setFetching(true);
      setFetchError(null);
      try {
        const res = await fetch(`/api/invoices/${invoiceId}`);
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          setFetchError(apiErrorMessage(err) || "Invoice not found");
          return;
        }
        const data = await res.json();
        const inv: FetchedInvoice = data.invoice;
        setOpenedAt(inv.updatedAt);
        const linkedId = inv.clientId ?? "";
        const saved = {
          clientId: linkedId,
          name: inv.customerName || "",
          email: inv.customerEmail || "",
          phone: inv.customerPhone || "",
          address: inv.customerAddress || "",
          abn: inv.customerABN || "",
        };
        setSavedCustomer(saved);
        belongsTo(saved);
        shownClientId.current = linkedId;
        setSelectedClientId(linkedId);
        setCustomerType(linkedId ? "client" : "manual");
        const invoiceGstRate = getGstTreatmentForCurrency(inv.currency).ratePercent;
        setDefaultGstRate(invoiceGstRate);
        setInvoiceCountry(inv.currency === "NZD" ? "NZ" : "AU");
        if (inv.status !== "DRAFT") {
          setFetchError("Only draft invoices can be edited.");
          return;
        }
        fillIn(saved);
        setInvoiceDate(
          inv.invoiceDate
            ? toLocalDateInputValue(writtenDay(inv.invoiceDate))
            : toLocalDateInputValue(),
        );
        setDueDate(
          inv.dueDate
            ? toLocalDateInputValue(writtenDay(inv.dueDate))
            : addDaysLocalDateInputValue(new Date(), 30),
        );
        if (inv.invoiceDate && inv.dueDate) {
          const days = Math.round(
            (writtenDay(inv.dueDate).getTime() -
              writtenDay(inv.invoiceDate).getTime()) /
              (24 * 60 * 60 * 1000),
          );
          setDueInDays(days >= 0 ? days : 30);
        }
        savedLineIds.current = new Set(inv.lineItems?.map((li) => li.id));
        setLineItems(
          inv.lineItems?.length
            ? inv.lineItems.map((li) => ({
                id: li.id || crypto.randomUUID(),
                description: li.description || "",
                category: li.category || "",
                quantity: li.quantity ?? 1,
                unitPrice:
                  typeof li.unitPrice === "number" ? li.unitPrice / 100 : 0,
                gstRate: li.gstRate ?? invoiceGstRate,
              }))
            : [
                {
                  id: crypto.randomUUID(),
                  description: "",
                  category: "",
                  quantity: 1,
                  unitPrice: NaN,
                  gstRate: invoiceGstRate,
                },
              ],
        );
        if (inv.discountAmount != null && inv.discountAmount > 0) {
          setDiscountType("amount");
          setDiscountAmount((inv.discountAmount / 100).toFixed(2));
        } else if (
          inv.discountPercentage != null &&
          inv.discountPercentage > 0
        ) {
          setDiscountType("percentage");
          setDiscountPercentage(String(inv.discountPercentage));
        }
        if (inv.shippingAmount != null && inv.shippingAmount > 0) {
          setShippingAmount((inv.shippingAmount / 100).toFixed(2));
        }
        setNotes(inv.notes || "");
        setTerms(inv.terms || "");
        // One left out is printed as the usual words, so those are what it has.
        setFooter(inv.footer ?? USUAL_FOOTER);
      } catch {
        setFetchError("Failed to load invoice");
      } finally {
        setFetching(false);
      }
    };
    fetchInvoice();
  }, [invoiceId]);

  // Only when the person changes one of these: the saved due date is theirs,
  // and opening the invoice must not move it.
  const moveDueDate = (from: string, days: number) => {
    // Parse the YYYY-MM-DD input as a LOCAL calendar date (not UTC).
    const [y, m, d] = from.split("-").map((n) => parseInt(n, 10));
    if (!y || !m || !d) return;
    setDueDate(addDaysLocalDateInputValue(new Date(y, m - 1, d), days));
  };

  useEffect(() => {
    if (selectedClientId === shownClientId.current) return;
    // The invoice's own client comes back as the invoice has them: what was
    // typed for this invoice can differ from what is kept for the client.
    const client =
      selectedClientId && selectedClientId === savedCustomer.clientId
        ? { ...savedCustomer, id: savedCustomer.clientId }
        : clients.find((c) => c.id === selectedClientId);
    if (!client) return;
    shownClientId.current = client.id;
    const details = {
      name: client.name,
      email: client.email,
      phone: client.phone || "",
      address: client.address || "",
      // A client has no saved ABN, and the last customer's is not theirs.
      abn: client.id === savedCustomer.clientId ? savedCustomer.abn : "",
    };
    fillIn(details);
    belongsTo(details);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once for each client chosen
  }, [selectedClientId, clients, savedCustomer]);

  useEffect(() => {
    fetch("/api/clients?limit=100")
      .then((r) => (r.ok ? r.json() : { clients: [] }))
      .then((d) => setClients(d.clients || []))
      .catch(() => {})
      .finally(() => setLoadingClients(false));
  }, []);

  const addLineItem = () => {
    setLineItems((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        description: "",
        category: "",
        quantity: 1,
        unitPrice: NaN,
        gstRate: defaultGstRate,
      },
    ]);
  };

  const addSuggestedLine = (line: SuggestedLineView) => {
    if (line.unitPriceCents === null) return;
    const added: LineItem = {
      id: crypto.randomUUID(),
      description: line.description,
      category: line.category,
      quantity: line.quantity,
      unitPrice: line.unitPriceCents / 100,
      gstRate: line.gstRatePercent,
    };
    setLineItems((prev) => {
      // Replace the single blank starter line rather than leaving it empty.
      const blank =
        prev.length === 1 && !prev[0].description.trim() && !prev[0].unitPrice;
      return blank ? [added] : [...prev, added];
    });
    setAddedSuggestionKeys((prev) => new Set(prev).add(line.key));
  };

  const removeLineItem = (id: string) => {
    if (lineItems.length <= 1) {
      toast.error("At least one line item is required");
      return;
    }
    setLineItems((prev) => prev.filter((item) => item.id !== id));
  };

  const updateLineItem = (
    id: string,
    field: keyof LineItem,
    value: string | number,
  ) => {
    setLineItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, [field]: value } : item)),
    );
  };

  const calculateFinancials = () => {
    // Mirror the server's persisted computation exactly (lib/invoices/calc),
    // converting the form's dollar inputs to integer cents first.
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
      defaultGstRatePercent: defaultGstRate,
    });
    return {
      subtotal: subtotalExGST,
      gst: gstAmount,
      total: totalIncGST,
    };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!invoiceId) return;
    if (!customerName.trim()) {
      toast.error("Customer name is required");
      return;
    }
    if (!customerEmail.trim()) {
      toast.error("Customer email is required");
      return;
    }
    if (checkCustomer()) {
      toast.error(ANSWER_FIRST);
      return;
    }

    const lineError = lineItemsError(lineItems);
    if (lineError) {
      toast.error(lineError);
      return;
    }

    setLoading(true);
    try {
      const payload: Record<string, unknown> = {
        expectedUpdatedAt: openedAt,
        // Whose details these are was checked, or asked, just now.
        customerConfirmed: true,
        customerName: customerName.trim(),
        customerEmail: customerEmail.trim(),
        customerPhone: customerPhone.trim() || null,
        customerAddress: customerAddress.trim() || null,
        customerABN: customerABN.trim() || null,
        invoiceDate,
        dueDate,
        lineItems: lineItems.map((item) => ({
          id: savedLineIds.current.has(item.id) ? item.id : undefined,
          description: item.description.trim(),
          category: item.category?.trim() || null,
          quantity: item.quantity,
          unitPrice: dollarsToCents(item.unitPrice),
          gstRate: item.gstRate,
        })),
        notes: notes.trim() || null,
        terms: terms.trim() || null,
        // Emptied, it stays empty: the PDF puts the usual words in for none.
        footer: footer.trim(),
      };
      // Typed in by hand means no client, so an earlier link is taken off.
      payload.clientId =
        customerType === "client" && selectedClientId ? selectedClientId : null;
      // Always sent: an emptied field must clear the saved discount or
      // shipping, and a field left out keeps it.
      payload.discountAmount =
        discountType === "amount" && discountAmount
          ? dollarsToCents(parseFloat(discountAmount))
          : null;
      payload.discountPercentage =
        discountType === "percentage" && discountPercentage
          ? parseFloat(discountPercentage)
          : null;
      payload.shippingAmount = shippingAmount
        ? dollarsToCents(parseFloat(shippingAmount))
        : null;

      const res = await fetch(`/api/invoices/${invoiceId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        toast.success("Invoice updated successfully");
        router.push(`/dashboard/invoices/${invoiceId}`);
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(apiErrorMessage(err) || "Failed to update invoice");
      }
    } catch (err) {
      console.error(err);
      toast.error("An error occurred while updating the invoice");
    } finally {
      setLoading(false);
    }
  };

  const financials = calculateFinancials();

  if (fetching) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="animate-spin rounded-full h-10 w-10 border-2 border-brand-harbour-500 border-t-transparent" />
      </div>
    );
  }

  if (fetchError || !invoiceId) {
    return (
      <div className="max-w-lg mx-auto px-4 py-12 text-center">
        <p className="text-brand-slate dark:text-slate-400 mb-4">{fetchError || "Invalid invoice"}</p>
        <Link
          href="/dashboard/invoices"
          className="inline-flex items-center gap-2 px-4 py-2 bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white rounded-lg transition-colors"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Invoices
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-12">
      <div className="flex items-center gap-4">
        <button
          type="button"
          onClick={() => router.push(`/dashboard/invoices/${invoiceId}`)}
          className="p-2 hover:bg-brand-cream dark:hover:bg-slate-700 rounded-lg transition-colors"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
            Edit Invoice
          </h1>
          <p className="text-slate-600 dark:text-slate-400">
            Update the details below
          </p>
        </div>
      </div>

      <form method="post"
        onSubmit={handleSubmit}
      >
        {/* What is typed while it is being saved would not be in it. */}
        <fieldset
          disabled={loading}
          className="m-0 grid min-w-0 grid-cols-1 gap-6 border-0 p-0 lg:grid-cols-3"
        >
        <div className="lg:col-span-2 space-y-6">
          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
              Customer Information
            </h2>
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
                  Existing Client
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
                    fillIn({ name: "", email: "", phone: "", address: "", abn: "" });
                    belongsTo(null);
                    shownClientId.current = "";
                  }}
                  className={`flex items-center gap-2 px-4 py-2 rounded-lg border-2 transition-colors ${
                    customerType === "manual"
                      ? "border-brand-harbour-500 bg-brand-harbour-500/10 text-brand-harbour-600 dark:text-brand-harbour-400"
                      : "border-slate-300 dark:border-slate-600 hover:border-slate-400"
                  }`}
                >
                  <FileText className="h-4 w-4" />
                  Manual Entry
                </button>
              </div>
            </div>
            {customerType === "client" && (
              <div className="space-y-4 mb-4">
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Select Client *
                </label>
                <select
                  value={selectedClientId}
                  onChange={(e) => setSelectedClientId(e.target.value)}
                  required
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white"
                >
                  <option value="">Choose a client...</option>
                  {savedCustomer.clientId &&
                    !clients.some((c) => c.id === savedCustomer.clientId) && (
                      <option value={savedCustomer.clientId}>
                        {savedCustomer.name}
                      </option>
                    )}
                  {clients.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {c.company ? ` (${c.company})` : ""}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="space-y-4 mt-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Customer Name *
                </label>
                <input
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  onBlur={checkCustomer}
                  required
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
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
                    onBlur={checkCustomer}
                    required
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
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
                  onBlur={checkCustomer}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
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
                  onBlur={checkCustomer}
                  rows={2}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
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
                  onBlur={checkCustomer}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
              {question && <SameCustomerQuestion {...question} />}
            </div>
          </div>

          {invoiceId && (
            <BillableSuggestionsPanel
              invoiceId={invoiceId}
              country={invoiceCountry}
              addedKeys={addedSuggestionKeys}
              onAdd={addSuggestedLine}
            />
          )}

          <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                Line Items
              </h2>
              <button
                type="button"
                onClick={addLineItem}
                className="flex items-center gap-2 px-3 py-1.5 bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white rounded-lg text-sm transition-colors"
              >
                <Plus className="h-4 w-4" />
                Add Item
              </button>
            </div>
            <div className="space-y-3">
              {lineItems.map((item) => (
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
                      className="w-full px-2 py-1.5 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>
                  <div className="col-span-2">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Qty *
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
                      min={0}
                      className="w-full px-2 py-1.5 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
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
                      // RA-7650: a Rounding line can be negative.
                      min={
                        item.category === ROUNDING_LINE_CATEGORY ? undefined : 0
                      }
                      className="w-full px-2 py-1.5 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
                    />
                  </div>
                  <div className="col-span-2">
                    {/* RA-7896: the line ex GST and inc GST, per line, by the
                        same rule the server saves. */}
                    <div className="px-2 py-1.5 bg-slate-100 dark:bg-slate-600 rounded text-slate-900 dark:text-white">
                      <LineExIncPrices
                        amounts={lineAmountsCents(
                          item.quantity,
                          dollarsToCents(item.unitPrice || 0),
                          item.gstRate,
                        )}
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
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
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
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
                  />
                ) : (
                  <input
                    type="number"
                    step="0.01"
                    value={discountPercentage}
                    onChange={(e) => setDiscountPercentage(e.target.value)}
                    placeholder="0"
                    max={100}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
                  />
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Shipping ($)
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={shippingAmount}
                  onChange={(e) => setShippingAmount(e.target.value)}
                  placeholder="0.00"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
            </div>
          </div>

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
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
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
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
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
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
            </div>
          </div>
        </div>

        <div className="space-y-6">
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
                  onChange={(e) => {
                    setInvoiceDate(e.target.value);
                    moveDueDate(e.target.value, dueInDays);
                  }}
                  required
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Due In (Days)
                </label>
                <input
                  type="number"
                  value={dueInDays}
                  onChange={(e) => {
                    const days = parseInt(e.target.value, 10) || 0;
                    setDueInDays(days);
                    moveDueDate(invoiceDate, days);
                  }}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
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
                  className="w-full px-3 py-2 bg-white dark:bg-slate-700 border border-slate-300 dark:border-slate-600 rounded-lg text-slate-900 dark:text-white focus:ring-2 focus:ring-brand-harbour-500"
                />
              </div>
            </div>
          </div>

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
                  ${(financials.gst / 100).toFixed(2)}
                </span>
              </div>
              <div className="flex justify-between text-lg font-bold pt-2 border-t border-slate-200 dark:border-slate-700">
                <span className="text-slate-900 dark:text-white">Total</span>
                <span className="text-slate-900 dark:text-white">
                  ${(financials.total / 100).toFixed(2)}
                </span>
              </div>
            </div>
          </div>

          <div className="space-y-3">
            <button
              type="submit"
              disabled={loading}
              className="w-full px-4 py-3 bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white rounded-lg font-medium transition-colors disabled:opacity-50"
            >
              {loading ? "Updating..." : "Update Invoice"}
            </button>
            <button
              type="button"
              onClick={() => router.push(`/dashboard/invoices/${invoiceId}`)}
              disabled={loading}
              className="w-full px-4 py-2 border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
        </fieldset>
      </form>
    </div>
  );
}
