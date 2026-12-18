import { useEffect, useState, type FormEvent } from "react";
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signOut,
  type User,
} from "firebase/auth";
import { auth } from "./lib/firebase";
import {
  createOrder,
  initiatePayment,
  newIdempotencyKey,
  type PaymentResponse,
} from "./lib/paymentApi";

function authErrorMessage(err: unknown): string {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code)
      : "";
  switch (code) {
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
      return "Invalid email or password.";
    case "auth/email-already-in-use":
      return "An account with this email already exists.";
    case "auth/weak-password":
      return "Password must be at least 6 characters.";
    case "auth/invalid-email":
      return "Please enter a valid email address.";
    case "auth/too-many-requests":
      return "Too many attempts. Please try again later.";
    default:
      return err instanceof Error ? err.message : "Authentication failed.";
  }
}

function responseErrorMessage(result: PaymentResponse, fallback: string): string {
  const code = typeof result.data.code === "string" ? ` ${result.data.code}` : "";
  const message = typeof result.data.message === "string" ? result.data.message : fallback;
  return `HTTP ${result.status}${code}: ${message}`;
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);

  // Auth form
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authMessage, setAuthMessage] = useState("");

  // Create order form
  const [newOrderAmount, setNewOrderAmount] = useState("150000");
  const [newOrderCurrency, setNewOrderCurrency] = useState("USD");
  const [newOrderDescription, setNewOrderDescription] = useState("");
  const [orderBusy, setOrderBusy] = useState(false);
  const [orderMessage, setOrderMessage] = useState("");
  const [orderError, setOrderError] = useState("");

  // Payment form
  const [orderId, setOrderId] = useState("1");
  const [paymentMethod, setPaymentMethod] = useState("card");
  const [amountMinor, setAmountMinor] = useState("150000");
  const [currency, setCurrency] = useState("USD");
  const [idempotencyKey, setIdempotencyKey] = useState(() => newIdempotencyKey());
  const [payBusy, setPayBusy] = useState(false);
  const [paymentResult, setPaymentResult] = useState<PaymentResponse | null>(null);
  const [paymentError, setPaymentError] = useState("");

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthReady(true);
    });
    return unsubscribe;
  }, []);

  function regenerateKey() {
    setIdempotencyKey(newIdempotencyKey());
  }

  async function handleSignIn(e: FormEvent) {
    e.preventDefault();
    setAuthMessage("");
    setAuthBusy(true);
    try {
      await signInWithEmailAndPassword(auth, email.trim(), password);
      setPassword("");
    } catch (err) {
      setAuthMessage(authErrorMessage(err));
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleSignUp(e: FormEvent) {
    e.preventDefault();
    setAuthMessage("");
    setAuthBusy(true);
    try {
      const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
      setPassword("");
      let message =
        "Account created. Check your inbox for a Firebase verification link, then sign in. A verified email is required to link an existing local account (such as the seeded demo user).";
      try {
        await sendEmailVerification(credential.user);
      } catch {
        message =
          "Account created, but Firebase could not send a verification email. Verification is required before linking an existing local account; check the Firebase email settings and try again.";
      }
      // Verification links are opened in a new session/tab; sign out so the
      // user signs in again and receives a token with email_verified = true.
      await signOut(auth);
      setAuthMessage(message);
    } catch (err) {
      setAuthMessage(authErrorMessage(err));
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleSignOut() {
    setPaymentResult(null);
    setPaymentError("");
    setOrderMessage("");
    setOrderError("");
    regenerateKey();
    await signOut(auth);
  }

  async function handleCreateOrder(e: FormEvent) {
    e.preventDefault();
    if (!user) return;
    setOrderBusy(true);
    setOrderError("");
    setOrderMessage("");
    try {
      const idToken = await user.getIdToken();
      const description = newOrderDescription.trim();
      const result = await createOrder(idToken, {
        amount_minor: Number(newOrderAmount),
        currency: newOrderCurrency.toUpperCase(),
        ...(description ? { description } : {}),
      });

      if (result.status === 201) {
        const createdId = String(result.data.order_id);
        setOrderId(createdId);
        setAmountMinor(newOrderAmount);
        setCurrency(newOrderCurrency.toUpperCase());
        setPaymentResult(null);
        setPaymentError("");
        regenerateKey();
        setOrderMessage(`Order ${createdId} created with status PENDING. You can pay it below.`);
      } else {
        setOrderError(responseErrorMessage(result, "Could not create order."));
      }
    } catch (err) {
      setOrderError(err instanceof Error ? err.message : "Request failed.");
    } finally {
      setOrderBusy(false);
    }
  }

  async function handlePay(e: FormEvent) {
    e.preventDefault();
    if (!user) return;

    // Idempotency is handled internally. Reuse the key for the same payload;
    // after a definite provider failure, the next attempt automatically gets
    // a fresh key because failed keys always replay their stored failure.
    const keyToUse =
      paymentResult?.data.code === "PROVIDER_FAILURE" ? newIdempotencyKey() : idempotencyKey;
    if (keyToUse !== idempotencyKey) setIdempotencyKey(keyToUse);

    setPayBusy(true);
    setPaymentError("");
    setPaymentResult(null);
    try {
      const idToken = await user.getIdToken();
      const result = await initiatePayment(
        idToken,
        {
          order_id: Number(orderId),
          payment_method: paymentMethod,
          amount_minor: Number(amountMinor),
          currency: currency.toUpperCase(),
        },
        keyToUse
      );
      setPaymentResult(result);
    } catch (err) {
      setPaymentError(err instanceof Error ? err.message : "Request failed.");
    } finally {
      setPayBusy(false);
    }
  }

  return (
    <main className="app">
      <header className="hero">
        <h1>Banking System</h1>
        <p>Firebase email/password auth + idempotent payment API</p>
      </header>

      {!authReady ? (
        <p className="muted">Loading…</p>
      ) : !user ? (
        <section className="card">
          <h2>Sign in with Email &amp; Password</h2>
          <form className="form" onSubmit={handleSignIn}>
            <label>
              Email
              <input
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </label>
            <label>
              Password
              <input
                type="password"
                required
                minLength={6}
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="At least 6 characters"
              />
            </label>
            <div className="row">
              <button type="submit" disabled={authBusy}>
                {authBusy ? "Working…" : "Sign in"}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={authBusy}
                onClick={handleSignUp}
              >
                Create account
              </button>
            </div>
          </form>
          {authMessage && <p className="error">{authMessage}</p>}
        </section>
      ) : (
        <>
          <section className="card">
            <div className="account">
              <div>
                <strong>{user.email}</strong>
                <span className="muted">Firebase UID: {user.uid}</span>
              </div>
              <button className="secondary" onClick={handleSignOut}>
                Sign out
              </button>
            </div>
          </section>

          <section className="card">
            <h2>Create an order</h2>
            <p className="muted">
              Creates a <code>PENDING</code> order owned by your account. Its ID and amount will be
              filled into the payment form automatically.
            </p>
            <form className="form" onSubmit={handleCreateOrder}>
              <div className="grid">
                <label>
                  Amount (minor units)
                  <input
                    type="number"
                    min="1"
                    required
                    value={newOrderAmount}
                    onChange={(e) => setNewOrderAmount(e.target.value)}
                  />
                </label>
                <label>
                  Currency
                  <input
                    type="text"
                    required
                    minLength={3}
                    maxLength={3}
                    value={newOrderCurrency}
                    onChange={(e) => setNewOrderCurrency(e.target.value)}
                  />
                </label>
                <label>
                  Description (optional)
                  <input
                    type="text"
                    maxLength={255}
                    value={newOrderDescription}
                    onChange={(e) => setNewOrderDescription(e.target.value)}
                    placeholder="Order description"
                  />
                </label>
              </div>
              <button type="submit" disabled={orderBusy}>
                {orderBusy ? "Creating…" : "Create order"}
              </button>
            </form>
            {orderError && <p className="error">{orderError}</p>}
            {orderMessage && <p className="muted">{orderMessage}</p>}
          </section>

          <section className="card">
            <h2>Make a payment</h2>
            <p className="muted">
              Sends the Firebase ID token to <code>POST /api/payment</code> with automatic
              idempotency protection.
            </p>
            <form className="form" onSubmit={handlePay}>
              <div className="grid">
                <label>
                  Order ID
                  <input
                    type="number"
                    min="1"
                    required
                    value={orderId}
                    onChange={(e) => {
                      setOrderId(e.target.value);
                      regenerateKey();
                    }}
                  />
                </label>
                <label>
                  Payment method
                  <select
                    value={paymentMethod}
                    onChange={(e) => {
                      setPaymentMethod(e.target.value);
                      regenerateKey();
                    }}
                  >
                    <option value="card">card</option>
                    <option value="bank">bank</option>
                    <option value="wallet">wallet</option>
                  </select>
                </label>
                <label>
                  Amount (minor units)
                  <input
                    type="number"
                    min="1"
                    required
                    value={amountMinor}
                    onChange={(e) => {
                      setAmountMinor(e.target.value);
                      regenerateKey();
                    }}
                  />
                </label>
                <label>
                  Currency
                  <input
                    type="text"
                    required
                    minLength={3}
                    maxLength={3}
                    value={currency}
                    onChange={(e) => {
                      setCurrency(e.target.value);
                      regenerateKey();
                    }}
                  />
                </label>
              </div>
              <p className="muted">
                Repeated clicks with unchanged details reuse the same key, so they cannot create a
                duplicate charge. Changing payment details creates a fresh key automatically; a
                definite failure also uses a fresh key on your next attempt.
              </p>
              <button type="submit" disabled={payBusy}>
                {payBusy ? "Sending…" : "Pay"}
              </button>
            </form>
            {paymentError && <p className="error">{paymentError}</p>}
            {paymentResult?.idempotentReplayed && (
              <p className="muted">
                This payment was already processed. Showing the saved response; no new payment or
                gateway charge was created.
              </p>
            )}
            {paymentResult && !paymentResult.idempotentReplayed && paymentResult.data.status === "PENDING" && (
              <p className="muted">
                Payment accepted. The worker is processing it now; click Pay again shortly to see
                its final result.
              </p>
            )}
            {paymentResult && (
              <pre className="result">
                HTTP {paymentResult.status}
                {"\n"}
                {JSON.stringify(paymentResult.data, null, 2)}
              </pre>
            )}
          </section>
        </>
      )}
    </main>
  );
}
