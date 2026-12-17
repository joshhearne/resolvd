import React from "react";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { Toaster } from "react-hot-toast";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { BrandingProvider } from "./context/BrandingContext";
import { StatusesProvider } from "./context/StatusesContext";
import { ThemeProvider } from "./context/ThemeContext";
import Layout from "./components/Layout";
import Dashboard from "./pages/Dashboard";
import TicketList from "./pages/TicketList";
import Tasks from "./pages/Tasks";
import Time from "./pages/Time";
import NewTicket from "./pages/NewTicket";
import TicketDetail from "./pages/TicketDetail";
import Admin from "./pages/Admin";
import AdminUsers from "./pages/AdminUsers";
import AdminAuth from "./pages/AdminAuth";
import AdminBranding from "./pages/AdminBranding";
import AdminExport from "./pages/AdminExport";
import AdminStatuses from "./pages/AdminStatuses";
import AdminCompanies from "./pages/AdminCompanies";
import AdminEmailTemplates from "./pages/AdminEmailTemplates";
import AdminInbound from "./pages/AdminInbound";
import AdminSupport from "./pages/AdminSupport";
import AdminEncryption from "./pages/AdminEncryption";
import AdminEmailBackends from "./pages/AdminEmailBackends";
import AdminAiAssist from "./pages/AdminAiAssist";
import AdminTroveKb from "./pages/AdminTroveKb";
import AdminMerge from "./pages/AdminMerge";
import AdminAlertSources from "./pages/AdminAlertSources";
import AdminSoftwareAliases from "./pages/AdminSoftwareAliases";
import AdminSystemHealth from "./pages/AdminSystemHealth";
import AdminCannedResponses from "./pages/AdminCannedResponses";
import AdminLabelPrinter from "./pages/AdminLabelPrinter";
import AdminSlaPolicies from "./pages/AdminSlaPolicies";
import AdminTicketSchedules from "./pages/AdminTicketSchedules";
import AdminAssignmentPolicies from "./pages/AdminAssignmentPolicies";
import AdminDedupOmitRules from "./pages/AdminDedupOmitRules";
import AdminEscalationPolicies from "./pages/AdminEscalationPolicies";
import AdminOnCall from "./pages/AdminOnCall";
import AdminCustomFields from "./pages/AdminCustomFields";
import AdminForms from "./pages/AdminForms";
import AdminTimeTracking from "./pages/AdminTimeTracking";
import PrintExport from "./pages/PrintExport";
import Projects from "./pages/Projects";
import ProjectDetail from "./pages/ProjectDetail";
import ProjectPlan from "./pages/ProjectPlan";
import Inventory from "./pages/Inventory";
import SoftwareInventory from "./pages/SoftwareInventory";
import SoftwareLicenses from "./pages/SoftwareLicenses";
import CalendarPage from "./pages/CalendarPage";
import AdminCallingApps from "./pages/AdminCallingApps";
import AdminImport from "./pages/AdminImport";
import Consumables from "./pages/Consumables";
import Alerts from "./pages/Alerts";
import AlertDetail from "./pages/AlertDetail";
import StatusPages from "./pages/StatusPages";
import Maintenance from "./pages/Maintenance";
import Login from "./pages/Login";
import MfaChallenge from "./pages/MfaChallenge";
import MfaSetup from "./pages/MfaSetup";
import AccountSettings from "./pages/AccountSettings";
import AccountPreferences from "./pages/AccountPreferences";
import AccountProfile from "./pages/account/AccountProfile";
import AccountCalendar from "./pages/account/AccountCalendar";
import AccountPassword from "./pages/account/AccountPassword";
import ForgotPassword from "./pages/ForgotPassword";
import ResetPassword from "./pages/ResetPassword";
import AcceptInvite from "./pages/AcceptInvite";
import Help from "./pages/Help";
import KbIndex from "./pages/KbIndex";
import KbProject from "./pages/KbProject";
import KbArticle from "./pages/KbArticle";
import TroveKbArticle from "./pages/TroveKbArticle";
import TroveKbCollection from "./pages/TroveKbCollection";
import KbEditor from "./pages/KbEditor";

function ProtectedRoute({ children, adminOnly = false, handlerOnly = false }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading)
    return (
      <div className="flex items-center justify-center h-screen text-fg-muted">
        Loading...
      </div>
    );
  if (!user) {
    // Preserve where the user was headed (e.g. a ticket deep-linked from a
    // mention email) so login can return them there instead of the dashboard.
    const returnTo = location.pathname + location.search;
    const q =
      returnTo && returnTo !== "/"
        ? `?returnTo=${encodeURIComponent(returnTo)}`
        : "";
    return <Navigate to={`/login${q}`} replace />;
  }
  if (adminOnly && !["Admin", "Manager"].includes(user.role))
    return <Navigate to="/" replace />;
  if (handlerOnly && !["Admin", "Manager", "Tech"].includes(user.role))
    return <Navigate to="/" replace />;
  return children;
}

function AppRoutes() {
  const { user, loading, pendingMfa } = useAuth();
  if (loading)
    return (
      <div className="flex items-center justify-center h-screen text-fg-muted">
        Loading...
      </div>
    );

  return (
    <Routes>
      <Route
        path="/login"
        element={user ? <Navigate to="/" replace /> : <Login />}
      />
      <Route
        path="/mfa-challenge"
        element={
          pendingMfa ? <MfaChallenge /> : <Navigate to="/login" replace />
        }
      />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/reset-password/:token" element={<ResetPassword />} />
      <Route path="/accept-invite/:token" element={<AcceptInvite />} />
      <Route
        path="/print-export"
        element={
          <ProtectedRoute adminOnly>
            <PrintExport />
          </ProtectedRoute>
        }
      />
      <Route
        path="/"
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      >
        <Route index element={<Navigate to="/dashboard" replace />} />
        <Route path="dashboard" element={<Dashboard />} />
        <Route path="tickets" element={<TicketList />} />
        <Route path="tasks" element={<Tasks />} />
        <Route path="calendar" element={<CalendarPage />} />
        <Route path="time" element={<Time />} />
        <Route
          path="tickets/new"
          element={
            <ProtectedRoute>
              <NewTicket />
            </ProtectedRoute>
          }
        />
        {/* Deep links: /tickets/new/<project>/<category>/<form> (+ ?field=… prefills) */}
        <Route
          path="tickets/new/*"
          element={
            <ProtectedRoute>
              <NewTicket />
            </ProtectedRoute>
          }
        />
        <Route path="tickets/:id" element={<TicketDetail />} />
        <Route path="help" element={<Help />} />
        <Route
          path="account/mfa"
          element={<Navigate to="/account/settings/mfa" replace />}
        />
        <Route path="account/settings" element={<AccountSettings />}>
          <Route index element={<Navigate to="profile" replace />} />
          <Route path="profile" element={<AccountProfile />} />
          <Route path="password" element={<AccountPassword />} />
          <Route path="mfa" element={<MfaSetup />} />
          <Route path="preferences" element={<AccountPreferences />} />
          <Route path="calendar" element={<AccountCalendar />} />
        </Route>
        <Route
          path="projects"
          element={
            <ProtectedRoute handlerOnly>
              <Projects />
            </ProtectedRoute>
          }
        />
        <Route
          path="projects/:id/plan"
          element={
            <ProtectedRoute>
              <ProjectPlan />
            </ProtectedRoute>
          }
        />
        <Route
          path="projects/:id"
          element={
            <ProtectedRoute adminOnly>
              <ProjectDetail />
            </ProtectedRoute>
          }
        />
        <Route
          path="alerts"
          element={
            <ProtectedRoute>
              <Alerts />
            </ProtectedRoute>
          }
        />
        <Route path="status" element={<ProtectedRoute><StatusPages /></ProtectedRoute>} />
        <Route path="status/:slug" element={<ProtectedRoute><StatusPages /></ProtectedRoute>} />
        <Route path="maintenance" element={<ProtectedRoute><Maintenance /></ProtectedRoute>} />
        <Route
          path="alerts/:id"
          element={
            <ProtectedRoute>
              <AlertDetail />
            </ProtectedRoute>
          }
        />
        <Route
          path="inventory/licenses"
          element={
            <ProtectedRoute handlerOnly>
              <SoftwareLicenses />
            </ProtectedRoute>
          }
        />
        <Route
          path="inventory/software"
          element={
            <ProtectedRoute handlerOnly>
              <SoftwareInventory />
            </ProtectedRoute>
          }
        />
        <Route
          path="inventory/:id"
          element={
            <ProtectedRoute handlerOnly>
              <Inventory />
            </ProtectedRoute>
          }
        />
        <Route
          path="inventory"
          element={
            <ProtectedRoute handlerOnly>
              <Inventory />
            </ProtectedRoute>
          }
        />
        <Route
          path="consumables"
          element={
            <ProtectedRoute handlerOnly>
              <Consumables />
            </ProtectedRoute>
          }
        />
        <Route
          path="consumables/:id"
          element={
            <ProtectedRoute handlerOnly>
              <Consumables />
            </ProtectedRoute>
          }
        />
        <Route path="kb" element={<ProtectedRoute><KbIndex /></ProtectedRoute>} />
        <Route path="kb/article/:id" element={<ProtectedRoute><TroveKbArticle /></ProtectedRoute>} />
        <Route path="kb/collection/:id" element={<ProtectedRoute><TroveKbCollection /></ProtectedRoute>} />
        <Route path="kb/:projectId" element={<ProtectedRoute><KbProject /></ProtectedRoute>} />
        <Route path="kb/:projectId/new" element={<ProtectedRoute><KbEditor /></ProtectedRoute>} />
        <Route path="kb/:projectId/:slug" element={<ProtectedRoute><KbArticle /></ProtectedRoute>} />
        <Route path="kb/:projectId/:slug/edit" element={<ProtectedRoute><KbEditor /></ProtectedRoute>} />
        <Route
          path="admin"
          element={
            <ProtectedRoute adminOnly>
              <Admin />
            </ProtectedRoute>
          }
        >
          <Route index element={<Navigate to="users" replace />} />
          <Route path="users" element={<AdminUsers />} />
          <Route path="auth" element={<AdminAuth />} />
          <Route path="statuses" element={<AdminStatuses />} />
          <Route path="branding" element={<AdminBranding />} />
          <Route path="export" element={<AdminExport />} />
          <Route path="companies" element={<AdminCompanies />} />
          <Route path="import" element={<AdminImport />} />
          <Route path="email-templates" element={<AdminEmailTemplates />} />
          <Route path="inbound" element={<AdminInbound />} />
          <Route path="support" element={<AdminSupport />} />
          <Route path="encryption" element={<AdminEncryption />} />
          <Route path="email-backends" element={<AdminEmailBackends />} />
          <Route path="ai-assist" element={<AdminAiAssist />} />
          <Route path="trove-kb" element={<AdminTroveKb />} />
          <Route path="merge" element={<AdminMerge />} />
          <Route path="alert-sources" element={<AdminAlertSources />} />
          <Route path="integrations" element={<AdminAlertSources />} />
          <Route path="software-aliases" element={<AdminSoftwareAliases />} />
          <Route path="calling-apps" element={<AdminCallingApps />} />
          <Route path="system-health" element={<AdminSystemHealth />} />
          <Route path="canned-responses" element={<AdminCannedResponses />} />
          <Route path="label-printer" element={<AdminLabelPrinter />} />
          <Route path="sla" element={<AdminSlaPolicies />} />
          <Route path="assignment" element={<AdminAssignmentPolicies />} />
          <Route path="dedup-omit-rules" element={<AdminDedupOmitRules />} />
          <Route path="escalations" element={<AdminEscalationPolicies />} />
          <Route path="oncall" element={<AdminOnCall />} />
          <Route path="custom-fields" element={<AdminCustomFields />} />
          <Route path="forms" element={<AdminForms />} />
          <Route path="ticket-schedules" element={<AdminTicketSchedules />} />
          <Route path="time-tracking" element={<AdminTimeTracking />} />
        </Route>
      </Route>
    </Routes>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <BrandingProvider>
          <StatusesProvider>
            <BrowserRouter>
              <Toaster position="top-right" toastOptions={{ duration: 4000 }} />
              <AppRoutes />
            </BrowserRouter>
          </StatusesProvider>
        </BrandingProvider>
      </AuthProvider>
    </ThemeProvider>
  );
}
