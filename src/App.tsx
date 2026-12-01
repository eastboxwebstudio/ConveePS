import React, { useState, useEffect, useCallback } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext.js';
import { Header } from './components/Header.js';
import { Sidebar, NavTab } from './components/Sidebar.js';
import { DashboardCards } from './components/DashboardCards.js';
import { ClinicalKanban } from './components/ClinicalKanban.js';
import { PatientCareBoard } from './components/PatientCareBoard.js';
import { PatientList } from './components/PatientList.js';
import { AdmissionModal } from './components/AdmissionModal.js';
import { MonitoringModal } from './components/MonitoringModal.js';
import { PatientDetailModal } from './components/PatientDetailModal.js';
import { DischargeModal } from './components/DischargeModal.js';
import { StaffManagement } from './components/StaffManagement.js';
import { AuditLogsView } from './components/AuditLogsView.js';
import { ReportsView } from './components/ReportsView.js';
import { SettingsView } from './components/SettingsView.js';
import { LoginView } from './components/LoginView.js';
import { PatientInventoryModule } from './components/PatientInventoryModule.js';
import { AppointmentsView } from './components/AppointmentsView.js';
import { Patient, DashboardStats, ZoneType, KanbanStage, AppNotification } from './types/index.js';
import {
  apiGetPatients,
  apiGetDashboardSummary,
  apiUpdateKanbanStage,
} from './lib/api.js';
import { Activity, ClipboardCheck, PackageCheck, Plus } from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { OfflineIndicator } from './components/OfflineIndicator.js';
import { NotificationBell } from './components/NotificationBell.js';
import { useNotifications } from './hooks/useNotifications.js';

function MainApp() {
  const { user, loading: authLoading } = useAuth();

  const [currentTab, setCurrentTab] = useState<NavTab>('dashboard');
  const [currentZone, setCurrentZone] = useState<ZoneType | ''>('');
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);

  // Data state
  const [patients, setPatients] = useState<Patient[]>([]);
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [loadingData, setLoadingData] = useState(false);

  // Modals state
  const [isAdmissionOpen, setIsAdmissionOpen] = useState(false);
  const [isMonitoringOpen, setIsMonitoringOpen] = useState(false);
  const [selectedPatientForMonitoring, setSelectedPatientForMonitoring] = useState<Patient | null>(null);
  const [detailPatientId, setDetailPatientId] = useState<string | null>(null);
  const [dischargeTarget, setDischargeTarget] = useState<Patient | null>(null);

  const handleNotificationNavigation = useCallback(
    (data: { patientId?: string | null; targetTab?: string | null }) => {
      if (data.targetTab) {
        setCurrentTab(data.targetTab as NavTab);
      }
      if (data.patientId && data.targetTab !== 'inventory' && data.targetTab !== 'appointments') {
        setDetailPatientId(data.patientId);
      }
    },
    []
  );

  const {
    notifications,
    unreadCount,
    refreshNotifications,
    markAsRead,
    markAllAsRead,
    isPushSupported,
    permission,
    isSubscribed,
    isIOSNotInstalled,
    pushBusy,
    pushMessage,
    pushError,
    pushStats,
    subscribePush,
    unsubscribePush,
    sendTestPush,
  } = useNotifications(handleNotificationNavigation);

  async function loadData() {
    if (!user) return;
    try {
      setLoadingData(true);
      const [patientsRes, statsRes] = await Promise.all([
        apiGetPatients({ zone: currentZone, status: 'Active' }),
        apiGetDashboardSummary(),
      ]);
      setPatients(patientsRes.patients);
      setStats(statsRes);
      refreshNotifications();
    } catch (err) {
      console.error('Failed to load application data:', err);
    } finally {
      setLoadingData(false);
    }
  }

  useEffect(() => {
    if (user) {
      loadData();
    }
  }, [user, currentZone]);

  if (authLoading) {
    return (
      <div className="min-h-screen bg-slate-900 flex items-center justify-center text-white">
        <div className="flex flex-col items-center gap-3">
          <Activity className="w-8 h-8 text-teal-400 animate-spin" />
          <span className="text-xs font-medium text-slate-400">Loading Convee CarePulse...</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return <LoginView />;
  }

  async function handleUpdateKanbanStage(admissionId: string, stage: KanbanStage) {
    await apiUpdateKanbanStage(admissionId, stage);
    await loadData();
  }

  return (
    <div className="min-h-screen bg-[#EAF1E9] flex antialiased text-slate-900">
      <Sidebar
        currentTab={currentTab}
        onSelectTab={(tab) => setCurrentTab(tab)}
        isOpen={isSidebarOpen}
        onClose={() => setIsSidebarOpen(false)}
        stats={stats}
      />

      <div className="flex-1 flex flex-col min-w-0 h-screen overflow-hidden">
        <Header
          currentZone={currentZone}
          onZoneChange={(zone) => setCurrentZone(zone)}
          onOpenAdmission={() => setIsAdmissionOpen(true)}
          onOpenMonitoring={() => {
            setSelectedPatientForMonitoring(null);
            setIsMonitoringOpen(true);
          }}
          onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
          notificationSlot={
            <NotificationBell
              notifications={notifications}
              unreadCount={unreadCount}
              isPushSupported={isPushSupported}
              isSubscribed={isSubscribed}
              isIOSNotInstalled={isIOSNotInstalled}
              pushBusy={pushBusy}
              onMarkAsRead={markAsRead}
              onMarkAllRead={markAllAsRead}
              onSubscribePush={subscribePush}
              onSendTest={() => sendTestPush('self')}
              onSelectNotification={(n: AppNotification) =>
                handleNotificationNavigation({
                  patientId: n.patient_id,
                  targetTab: n.target_tab,
                })
              }
              onNavigateSettings={() => setCurrentTab('settings')}
            />
          }
        />

        {/* Main Content Area */}
        <main className="flex-1 overflow-y-auto px-4 sm:px-6 pb-24 lg:pb-8 pt-1">
          <div className="max-w-7xl mx-auto space-y-6">
            {currentTab === 'dashboard' && (
              <DashboardCards
                stats={stats}
                onSelectPatient={(id) => setDetailPatientId(id)}
                onOpenAdmission={() => setIsAdmissionOpen(true)}
                onOpenMonitoring={() => {
                  setSelectedPatientForMonitoring(null);
                  setIsMonitoringOpen(true);
                }}
                onNavigateTab={(tab) => setCurrentTab(tab)}
              />
            )}

            {currentTab === 'patients' && (
              <PatientList
                patients={patients}
                onSelectPatient={(id) => setDetailPatientId(id)}
                onOpenMonitoringForPatient={(p) => {
                  setSelectedPatientForMonitoring(p);
                  setIsMonitoringOpen(true);
                }}
                onOpenDischargeForPatient={(p) => setDischargeTarget(p)}
                onOpenAdmission={() => setIsAdmissionOpen(true)}
                currentZone={currentZone}
                onZoneChange={(zone) => setCurrentZone(zone)}
              />
            )}

            {currentTab === 'appointments' && (
              <AppointmentsView
                patients={patients}
                onSelectPatientId={(id) => setDetailPatientId(id)}
              />
            )}

            {currentTab === 'inventory' && (
              <PatientInventoryModule
                patients={patients}
                onSelectPatientId={(id) => setDetailPatientId(id)}
              />
            )}

            {currentTab === 'kanban' && (
              <ClinicalKanban
                patients={patients}
                onSelectPatient={(id) => setDetailPatientId(id)}
                onUpdateStage={handleUpdateKanbanStage}
                onOpenMonitoringForPatient={(p) => {
                  setSelectedPatientForMonitoring(p);
                  setIsMonitoringOpen(true);
                }}
                onOpenDischargeForPatient={(p) => setDischargeTarget(p)}
                onRefresh={loadData}
              />
            )}

            {currentTab === 'care_board' && (
              <PatientCareBoard
                patients={patients}
                onSelectPatient={(id) => setDetailPatientId(id)}
                onOpenMonitoringForPatient={(p) => {
                  setSelectedPatientForMonitoring(p);
                  setIsMonitoringOpen(true);
                }}
              />
            )}

            {currentTab === 'monitoring' && (
              <PatientList
                patients={patients}
                onSelectPatient={(id) => setDetailPatientId(id)}
                onOpenMonitoringForPatient={(p) => {
                  setSelectedPatientForMonitoring(p);
                  setIsMonitoringOpen(true);
                }}
                onOpenDischargeForPatient={(p) => setDischargeTarget(p)}
                onOpenAdmission={() => setIsAdmissionOpen(true)}
                currentZone={currentZone}
                onZoneChange={(zone) => setCurrentZone(zone)}
              />
            )}

            {currentTab === 'reports' && <ReportsView />}

            {currentTab === 'staff' && <StaffManagement />}

            {currentTab === 'audit' && <AuditLogsView />}

            {currentTab === 'settings' && (
              <SettingsView
                pushProps={{
                  isPushSupported,
                  permission,
                  isSubscribed,
                  isIOSNotInstalled,
                  pushBusy,
                  pushMessage,
                  pushError,
                  pushStats,
                  onSubscribe: subscribePush,
                  onUnsubscribe: unsubscribePush,
                  onSendTest: sendTestPush,
                }}
              />
            )}
          </div>
        </main>
        
        {/* Mobile Sticky Quick Action Dock (3 Core Daily Tools grouped in one place for staff on phones) */}
        <div className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-slate-200/90 px-3 py-2 pb-[max(0.6rem,env(safe-area-inset-bottom))] shadow-[0_-4px_20px_rgba(0,0,0,0.08)] flex items-center justify-around gap-2">
          {/* Button 1: Record Vitals (DAPUD) */}
          <button
            type="button"
            onClick={() => {
              setSelectedPatientForMonitoring(null);
              setIsMonitoringOpen(true);
            }}
            className="flex-1 flex items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl bg-[#0B3B2C] active:bg-[#07281E] text-white text-xs font-bold shadow-xs active:scale-95 transition-all text-center cursor-pointer"
          >
            <ClipboardCheck className="w-4 h-4 text-[#C5E875] shrink-0" />
            <span className="truncate">Record Vitals</span>
          </button>

          {/* Button 2: Inventory & Meds */}
          <button
            type="button"
            onClick={() => setCurrentTab('inventory')}
            className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl text-xs font-bold active:scale-95 transition-all text-center cursor-pointer ${
              currentTab === 'inventory'
                ? 'bg-[#C5E875] text-[#0D382B] shadow-xs'
                : 'bg-[#EAF5DC] text-[#0B3B2C] border border-emerald-950/10'
            }`}
          >
            <PackageCheck className="w-4 h-4 shrink-0" />
            <span className="truncate">Inventory & Meds</span>
          </button>

          {/* Button 3: Admit Resident */}
          <button
            type="button"
            onClick={() => setIsAdmissionOpen(true)}
            className="flex-1 flex items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-800 border border-slate-200 text-xs font-bold active:scale-95 transition-all text-center cursor-pointer"
          >
            <Plus className="w-4 h-4 text-[#0B3B2C] shrink-0" />
            <span className="truncate">Admit</span>
          </button>
        </div>
      </div>

      {/* Modals */}
      <AdmissionModal
        isOpen={isAdmissionOpen}
        onClose={() => setIsAdmissionOpen(false)}
        onSuccess={() => loadData()}
        defaultZone={currentZone}
      />

      <ErrorBoundary
        fallbackTitle="Error Opening DAPUD Monitoring Module"
        onReset={() => {
          setIsMonitoringOpen(false);
          setSelectedPatientForMonitoring(null);
        }}
      >
        <MonitoringModal
          isOpen={isMonitoringOpen}
          onClose={() => {
            setIsMonitoringOpen(false);
            setSelectedPatientForMonitoring(null);
          }}
          onSuccess={() => loadData()}
          patients={patients}
          selectedPatient={selectedPatientForMonitoring}
        />
      </ErrorBoundary>

      <ErrorBoundary
        fallbackTitle="Error Opening Resident Profile"
        onReset={() => setDetailPatientId(null)}
      >
        <PatientDetailModal
          patientId={detailPatientId}
          onClose={() => setDetailPatientId(null)}
          onOpenMonitoring={(p) => {
            setSelectedPatientForMonitoring(p);
            setIsMonitoringOpen(true);
          }}
          onOpenDischarge={(p) => setDischargeTarget(p)}
        />
      </ErrorBoundary>

      <DischargeModal
        isOpen={!!dischargeTarget}
        onClose={() => setDischargeTarget(null)}
        onSuccess={() => loadData()}
        patient={dischargeTarget}
      />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary fallbackTitle="Convee CarePulse encountered an unexpected error">
      <AuthProvider>
        <MainApp />
        <OfflineIndicator />
      </AuthProvider>
    </ErrorBoundary>
  );
}
