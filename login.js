"use strict";

(() => {
  const $ = (id) => document.getElementById(id);

  async function request(url, body) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    return result;
  }

  function showError(id, error) {
    $(id).textContent = error.message;
    $(id).className = "feedback error";
  }

  function redirectForRole(role) {
    location.assign(role === "admin" ? "/admin" : "/");
  }

  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("login-error").textContent = "";
    try {
      const { role } = await request("/api/auth/login", {
        username: $("login-username").value.trim(),
        password: $("login-password").value
      });
      redirectForRole(role);
    } catch (error) {
      showError("login-error", error);
    }
  });

  $("setup-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("setup-error").textContent = "";
    if ($("setup-password").value !== $("setup-confirm").value) {
      return showError("setup-error", new Error("Passwords do not match."));
    }
    try {
      const { role } = await request("/api/auth/setup", {
        username: $("setup-username").value.trim(),
        password: $("setup-password").value
      });
      redirectForRole(role);
    } catch (error) {
      showError("setup-error", error);
    }
  });

  $("open-admin-reset").addEventListener("click", () => {
    $("login-form").classList.add("hidden");
    $("reset-admin-form").classList.remove("hidden");
    $("reset-admin-username").value = "admin";
  });
  $("cancel-admin-reset").addEventListener("click", () => {
    $("reset-admin-form").classList.add("hidden");
    $("login-form").classList.remove("hidden");
  });
  $("reset-admin-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("reset-admin-error").textContent = "";
    if ($("reset-admin-password").value !== $("reset-admin-confirm").value) {
      return showError("reset-admin-error", new Error("Passwords do not match."));
    }
    try {
      const { role } = await request("/api/auth/reset-admin", {
        username: $("reset-admin-username").value.trim(),
        password: $("reset-admin-password").value
      });
      redirectForRole(role);
    } catch (error) {
      showError("reset-admin-error", error);
    }
  });

  fetch("/api/auth/me", { cache: "no-store" })
    .then((response) => response.json())
    .then((user) => {
      if (user.authenticated) return redirectForRole(user.role);
      if (user.setupRequired) {
        $("setup-form").classList.remove("hidden");
      } else {
        $("login-form").classList.remove("hidden");
        $("open-admin-reset").classList.toggle("hidden", !user.canResetAdmin);
      }
    })
    .catch((error) => {
      $("login-form").classList.remove("hidden");
      showError("login-error", error);
    });
})();
