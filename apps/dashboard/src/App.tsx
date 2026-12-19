import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { ErrorBanner } from './components/ErrorBanner';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { ToastProvider } from './context/ToastContext';
import { WsProvider } from './context/WsContext';
import { ActivityPage } from './pages/ActivityPage';
import { AppDetailPage } from './pages/AppDetailPage';
import { AppsPage } from './pages/AppsPage';
import { DeploymentDetailPage } from './pages/DeploymentDetailPage';
import { DeploymentsPage } from './pages/DeploymentsPage';
import { DomainsPage } from './pages/DomainsPage';
import { IngressPage } from './pages/IngressPage';
import { JobsPage } from './pages/JobsPage';
import { LoginPage } from './pages/LoginPage';
import { MetricsPage } from './pages/MetricsPage';
import { OverviewPage } from './pages/OverviewPage';
import { ProjectDetailPage } from './pages/ProjectDetailPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { RuntimesPage } from './pages/RuntimesPage';
import { ServicesPage } from './pages/ServicesPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';

function DashboardRouter() {
  const { status, bootError, refreshAuth } = useAuth();

  if (status === 'loading') {
    return (
      <main className="auth-page" id="main-content">
        <p className="muted">Connecting to MeowDeploy…</p>
      </main>
    );
  }

  if (status === 'error') {
    return (
      <main className="auth-page" id="main-content">
        <div className="auth-card">
          <h1 className="page-title">Cannot reach server</h1>
          <ErrorBanner
            message={bootError ?? 'The MeowDeploy API server did not respond.'}
            onRetry={() => void refreshAuth()}
          />
        </div>
      </main>
    );
  }

  if (status === 'setup') {
    return (
      <Routes>
        <Route path="/setup" element={<SetupPage />} />
        <Route path="*" element={<Navigate to="/setup" replace />} />
      </Routes>
    );
  }

  if (status === 'unauthenticated') {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }

  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<OverviewPage />} />
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/projects/:projectId" element={<ProjectDetailPage />} />
        <Route path="/apps" element={<AppsPage />} />
        <Route path="/apps/:appId" element={<AppDetailPage />} />
        <Route path="/deployments" element={<DeploymentsPage />} />
        <Route path="/deployments/:deploymentId" element={<DeploymentDetailPage />} />
        <Route path="/domains" element={<DomainsPage />} />
        <Route path="/ingress" element={<IngressPage />} />
        <Route path="/services" element={<ServicesPage />} />
        <Route path="/jobs" element={<JobsPage />} />
        <Route path="/metrics" element={<MetricsPage />} />
        <Route path="/runtimes" element={<RuntimesPage />} />
        <Route path="/activity" element={<ActivityPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/login" element={<Navigate to="/" replace />} />
        <Route path="/setup" element={<Navigate to="/" replace />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AppShell>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <AuthProvider>
          <WsProvider>
            <BrowserRouter>
              <DashboardRouter />
            </BrowserRouter>
          </WsProvider>
        </AuthProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}
