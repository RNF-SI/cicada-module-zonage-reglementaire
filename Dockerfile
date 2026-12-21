# ============================================================================
# Stage 1 : Build Angular 22 (Debian glibc pour des builds esbuild/NG rapides)
# ============================================================================
FROM node:24-slim AS frontend-builder

ENV CI=true \
    NG_CLI_ANALYTICS=false

WORKDIR /build/frontend

COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

COPY frontend/angular.json frontend/tsconfig.json frontend/tsconfig.app.json ./
COPY frontend/src ./src

RUN --mount=type=cache,target=/build/frontend/.angular/cache \
    npm run build -- --progress=false

# ============================================================================
# Stage 2 : Runtime Python léger (sans Node.js)
# ============================================================================
FROM python:3.12-slim

# Contrat de métadonnées OCI reconnu automatiquement par CICADA
LABEL org.cicada.module.code="zonages_reglementaires"
LABEL org.cicada.module.name="Zonages réglementaires"
LABEL org.cicada.module.description="Bancarisation PostgreSQL/PostGIS des textes, zones géographiques et dispositions réglementaires (standard ZPF / LIFE Biodiv'France)."
LABEL org.cicada.module.version="0.3.1"
LABEL org.cicada.module.icon="fi-rr-layers"
LABEL org.cicada.module.color="primary"
LABEL org.cicada.module.port="8080"
# Gestion des accès activée par défaut dans CICADA pour permettre les demandes de rôles
# réglementaires (role_og:<id>, role_site:<id>) via POST /api/validations/request_module_access/ ;
# la lecture des données reste publique dans le module pour tous les utilisateurs autorisés.
LABEL org.cicada.module.requires_access="true"
LABEL org.cicada.module.access_mode="resource"
LABEL org.cicada.module.database="postgres"
LABEL org.cicada.module.storage="volume"
LABEL org.cicada.module.memory="512M"
LABEL org.cicada.module.cpus="1.0"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/module/backend \
    PORT=8080 \
    DATA_DIR=/module/data

WORKDIR /module

COPY backend/requirements.txt /module/backend/requirements.txt
RUN pip install --no-cache-dir -r /module/backend/requirements.txt

COPY backend /module/backend
COPY --from=frontend-builder /build/frontend/dist/browser /module/frontend/dist/browser

RUN mkdir -p /module/data/documents && \
    useradd -r -u 10001 -s /sbin/nologin moduleuser && \
    chown -R moduleuser:moduleuser /module

USER moduleuser

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
    CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health')" || exit 1

CMD ["python3", "/module/backend/manage.py"]
