import { MongoClient, Db, Collection, Document } from 'mongodb';
import 'dotenv/config';
import { logger } from './logger';

let client: MongoClient | null = null;
let connectPromise: Promise<MongoClient> | null = null;

// injects a mocked MongoClient for unit tests without triggering network connections or env checks
function setMockClient(mockClient: MongoClient | null): void {
  client = mockClient;
  connectPromise = null;
}

// lazily resolves the mongodb uri and establishes the shared singleton connection on first db access
async function getClient(): Promise<MongoClient> {
  if (client !== null) return client;
  if (connectPromise !== null) return connectPromise;

  const uri = process.env.MONGODB_URI ?? process.env.MONGO_URI;
  if (uri === undefined || uri.trim().length === 0) {
    const err = new Error('[CloudDB] MONGODB_URI or MONGO_URI must be set in environment');
    logger.error(err.message);
    throw err;
  }

  connectPromise = (async (): Promise<MongoClient> => {
    try {
      const newClient = new MongoClient(uri, {
        maxPoolSize: 15,
        serverSelectionTimeoutMS: 5000,
      });
      await newClient.connect();
      client = newClient;
      logger.info('[CloudDB] shared mongodb connection established');
      return client;
    } catch (error: unknown) {
      client = null;
      connectPromise = null;
      logger.error(
        `[CloudDB] mongodb connection failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  })();

  return connectPromise;
}

// returns the requested database handle from the shared mongodb client
async function getDb(dbName?: string): Promise<Db> {
  const c = await getClient();
  return dbName !== undefined ? c.db(dbName) : c.db();
}

// returns a typed collection handle used by protection modules, economy, and persistence helpers
async function getCollection<T extends Document = Document>(
  collectionName: string,
  dbName?: string,
): Promise<Collection<T>> {
  const db = await getDb(dbName);
  return db.collection<T>(collectionName);
}

// closes the active shared mongodb client and clears connection state for graceful shutdown or tests
async function closeConnection(): Promise<void> {
  if (client !== null) {
    await client.close();
    client = null;
    connectPromise = null;
    logger.info('[CloudDB] shared connection closed');
  }
}

export { getClient, getDb, getCollection, closeConnection, setMockClient };
