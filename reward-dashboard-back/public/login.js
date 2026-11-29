const form = document.querySelector("#loginForm");
const username = document.querySelector("#username");
const password = document.querySelector("#password");
const error = document.querySelector("#loginError");
const submit = document.querySelector("#submitLogin");

document.querySelector("#revealPassword").addEventListener("click", (event) => {
  const button = event.currentTarget;
  const showing = password.type === "text";
  password.type = showing ? "password" : "text";
  button.setAttribute("aria-pressed", String(!showing));
  button.setAttribute("aria-label", showing ? "Show password" : "Hide password");
  password.focus();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  error.hidden = true;
  const label = submit.querySelector(".submit-label");
  submit.disabled = true;
  label.textContent = "Signing in…";
  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ username: username.value, password: password.value }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not sign in.");
    location.replace("/");
  } catch (cause) {
    error.textContent = cause.message === "Failed to fetch" ? "Could not reach Rewards Central. Check your connection and try again." : cause.message;
    error.hidden = false;
    password.select();
  } finally {
    submit.disabled = false;
    label.textContent = "Sign in";
  }
});
