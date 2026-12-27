# The service with its dashboard. Build context is the repository root:
#   docker build -f reserve-once/Dockerfile .
FROM node:22-trixie-slim AS dashboard
WORKDIR /app/dashboard
COPY dashboard/package.json dashboard/package-lock.json ./
# The browser download is for the axe check, which does not run here.
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci
COPY dashboard ./
RUN npm run build

FROM eclipse-temurin:21-jdk AS service
WORKDIR /app/reserve-once
COPY reserve-once/gradlew reserve-once/settings.gradle reserve-once/build.gradle ./
COPY reserve-once/gradle gradle
COPY reserve-once/src src
COPY --from=dashboard /app/dashboard/dist /app/dashboard/dist
# The cache mount keeps the Gradle download and the libraries between builds.
RUN --mount=type=cache,target=/root/.gradle sh ./gradlew bootJar --no-daemon --console=plain

FROM eclipse-temurin:21-jre
COPY --from=service /app/reserve-once/build/libs/reserve-once.jar /app/reserve-once.jar
USER 10001
ENV JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=70
EXPOSE 8200
ENTRYPOINT ["java", "-jar", "/app/reserve-once.jar"]
