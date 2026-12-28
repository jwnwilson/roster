{{- define "roster.name" -}}
{{- .Chart.Name -}}
{{- end -}}

{{- define "roster.labels" -}}
app.kubernetes.io/name: {{ include "roster.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end -}}

{{- define "roster.selector" -}}
app.kubernetes.io/name: {{ include "roster.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Fails the render when sign-in is on without what it needs, so nothing is deployed half-open. */}}
{{- define "roster.validate" -}}
{{- if .Values.auth.enabled -}}
  {{- if not .Values.auth.clientId -}}
    {{- fail "auth.clientId is required when auth.enabled is true" -}}
  {{- end -}}
  {{- if not .Values.auth.allowedEmails -}}
    {{- fail "auth.allowedEmails must list at least one person: sign-up is open to nobody but the people listed" -}}
  {{- end -}}
{{- end -}}
{{- if not (hasPrefix "https://" .Values.publicUrl) -}}
  {{- fail "publicUrl must be https: sign-in cookies and Auth0 callbacks need it" -}}
{{- end -}}
{{- end -}}
