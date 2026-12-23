import type { ComponentType } from 'preact';

/** View modules, each loaded on demand in its own chunk. */
export const loadMesh = (): Promise<ComponentType> => import('../views/mesh/MeshView').then((m) => m.MeshView);
export const loadTimeline = (): Promise<ComponentType> => import('../views/timeline/TimelineView').then((m) => m.TimelineView);
export const loadDrill = (): Promise<ComponentType> => import('../views/drill/DrillView').then((m) => m.DrillView);
export const loadIncidents = (): Promise<ComponentType> => import('../views/incidents/IncidentList').then((m) => m.IncidentList);
export const loadIncident = (): Promise<ComponentType> => import('../views/incidents/IncidentDetail').then((m) => m.IncidentDetail);
export const loadReport = (): Promise<ComponentType> => import('../views/report/ReportView').then((m) => m.ReportView);
export const loadAdmin = (): Promise<ComponentType> => import('../views/admin/AdminView').then((m) => m.AdminView);
export const loadAnnouncements = (): Promise<ComponentType> => import('../views/announcements/AnnouncementsView').then((m) => m.AnnouncementsView);
